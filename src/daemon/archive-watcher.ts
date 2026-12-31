export const DEFAULT_ARCHIVE_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_ARCHIVE_REQUEST_TIMEOUT_MS = 3_000;

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

export type ArchiveWatcherState = "disabled" | "waiting_for_credentials" | "active" | "error";

export interface ArchiveWatcherStatus {
  state: ArchiveWatcherState;
  has_ls_address: boolean;
  has_csrf_token: boolean;
  ls_address: string | null;
  last_error: string | null;
  last_success_at: string | null;
}

export function normalizeLoopbackLsUrl(rawAddress: string): string | null {
  const trimmed = rawAddress.trim().replace(/\/+$/, "");
  if (!trimmed) {
    return null;
  }
  const hasExplicitScheme = trimmed.includes("://");
  const candidate = hasExplicitScheme ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (!LOOPBACK_HOSTNAMES.has(parsed.hostname)) {
    return null;
  }
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    return null;
  }
  return parsed.origin;
}

export function resolveArchivePollIntervalMs(value?: number, envValue?: string): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (envValue !== undefined && envValue.trim() !== "") {
    const parsed = Number(envValue);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return DEFAULT_ARCHIVE_POLL_INTERVAL_MS;
}

export interface FetchConversationArchivedOptions {
  lsAddress: string;
  csrfToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

type FetchConversationArchivedResult =
  | { ok: true; archived: boolean }
  | {
      ok: false;
      kind: "config" | "deleted" | "not_found" | "auth" | "http" | "network" | "parse";
      error: string;
    };

async function isNotFoundAnswer(res: Response): Promise<boolean> {
  try {
    return ((await res.json()) as { code?: unknown } | null)?.code === "not_found";
  } catch {
    // A body that is not JSON did not come from ConversationService.
    return false;
  }
}

async function fetchConversationArchivedResult(
  conversationId: string,
  options: FetchConversationArchivedOptions,
): Promise<FetchConversationArchivedResult> {
  const csrfToken = options.csrfToken.trim();
  if (!conversationId || !options.lsAddress.trim() || !csrfToken) {
    return { ok: false, kind: "config", error: "Missing LS address or CSRF token" };
  }

  const baseUrl = normalizeLoopbackLsUrl(options.lsAddress);
  if (!baseUrl) {
    return { ok: false, kind: "config", error: "Invalid non-loopback LS address" };
  }

  const url = `${baseUrl}/product.v1.ConversationService/GetConversation`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_ARCHIVE_REQUEST_TIMEOUT_MS;
  const fetchFn = options.fetchImpl ?? fetch;

  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken,
      },
      body: JSON.stringify({ conversationId }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) {
      // An unknown route is a 404 too; only Connect's own code says the conversation is gone.
      return (await isNotFoundAnswer(res))
        ? { ok: false, kind: "deleted", error: "Conversation not found" }
        : { ok: false, kind: "not_found", error: "Conversation not found (HTTP 404)" };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        kind: "auth",
        error: `ConversationService rejected credentials (HTTP ${res.status})`,
      };
    }
    if (!res.ok) {
      return { ok: false, kind: "http", error: `ConversationService returned HTTP ${res.status}` };
    }
    let payload: { annotations?: { archived?: unknown } };
    try {
      payload = (await res.json()) as { annotations?: { archived?: unknown } };
    } catch {
      return { ok: false, kind: "parse", error: "ConversationService returned invalid JSON" };
    }
    return { ok: true, archived: payload?.annotations?.archived === true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, kind: "network", error: `ConversationService unreachable: ${message}` };
  }
}

export async function fetchConversationArchived(
  conversationId: string,
  options: FetchConversationArchivedOptions,
): Promise<boolean> {
  const result = await fetchConversationArchivedResult(conversationId, options);
  return result.ok && result.archived;
}

/** A `Set` of ids, or one that outlives the process. */
export interface ConversationIdSet {
  has(conversationId: string): boolean;
  add(conversationId: string): unknown;
  delete(conversationId: string): unknown;
}

export interface ConversationArchiveWatcherOptions {
  getConversationIds: () => string[];
  /** Also called for a confirmed conversation that no longer exists. */
  onConversationArchived: (conversationId: string) => void | Promise<void>;
  /** Those seen to exist. One never seen is not taken as deleted when it is not found. */
  confirmedConversations?: ConversationIdSet;
  intervalMs?: number;
  requestTimeoutMs?: number;
  getLsAddress?: () => string;
  getCsrfToken?: () => string;
  fetchImpl?: typeof fetch;
  onDiagnostic?: (message: string) => void;
}

export class ConversationArchiveWatcher {
  private readonly getConversationIds: () => string[];
  private readonly onConversationArchived: (conversationId: string) => void | Promise<void>;
  private readonly confirmed: ConversationIdSet;
  private readonly intervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly getLsAddress: () => string;
  private readonly getCsrfToken: () => string;
  private readonly fetchImpl?: typeof fetch;
  private readonly onDiagnostic: (message: string) => void;
  private lsAddressOverride: string | null = null;
  private csrfTokenOverride: string | null = null;
  private lastError: string | null = null;
  private lastSuccessAt: string | null = null;
  private lastDiagnosticKey: string | null = null;
  private connectionGen = 0;
  private recheckPending = false;
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private stopped = false;

  constructor(options: ConversationArchiveWatcherOptions) {
    this.getConversationIds = options.getConversationIds;
    this.onConversationArchived = options.onConversationArchived;
    this.confirmed = options.confirmedConversations ?? new Set<string>();
    this.intervalMs = resolveArchivePollIntervalMs(
      options.intervalMs,
      process.env.TELRA_ARCHIVE_POLL_MS,
    );
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_ARCHIVE_REQUEST_TIMEOUT_MS;
    this.getLsAddress =
      options.getLsAddress ?? (() => process.env.ANTIGRAVITY_LS_ADDRESS?.trim() ?? "");
    this.getCsrfToken =
      options.getCsrfToken ?? (() => process.env.ANTIGRAVITY_CSRF_TOKEN?.trim() ?? "");
    this.fetchImpl = options.fetchImpl;
    this.onDiagnostic =
      options.onDiagnostic ??
      ((message: string) => {
        process.stderr.write(`[archive-watcher] ${message}\n`);
      });
  }

  private resolveCredentials(): { lsAddress: string; csrfToken: string } {
    const lsAddress = (this.lsAddressOverride ?? this.getLsAddress()).trim();
    const csrfToken = (this.csrfTokenOverride ?? this.getCsrfToken()).trim();
    return { lsAddress, csrfToken };
  }

  private emitDiagnosticOnce(key: string, message: string): void {
    if (this.lastDiagnosticKey === key) {
      return;
    }
    this.lastDiagnosticKey = key;
    this.onDiagnostic(message);
  }

  isEnabled(): boolean {
    return this.intervalMs > 0;
  }

  updateConnection(lsAddress: string, csrfToken: string): boolean {
    const normalizedUrl = normalizeLoopbackLsUrl(lsAddress);
    const trimmedToken = csrfToken.trim();
    if (!normalizedUrl || !trimmedToken) {
      return false;
    }
    const prev = this.resolveCredentials();
    const prevNormalized = normalizeLoopbackLsUrl(prev.lsAddress);
    const changed = prevNormalized !== normalizedUrl || prev.csrfToken !== trimmedToken;
    this.lsAddressOverride = normalizedUrl;
    this.csrfTokenOverride = trimmedToken;
    if (changed) {
      this.connectionGen += 1;
      this.lastError = null;
      this.lastDiagnosticKey = null;
      if (this.inFlight && this.isEnabled()) {
        this.recheckPending = true;
      }
    }
    return changed;
  }

  getStatus(): ArchiveWatcherStatus {
    const { lsAddress, csrfToken } = this.resolveCredentials();
    const normalizedUrl = lsAddress ? normalizeLoopbackLsUrl(lsAddress) : null;
    const hasLsAddress = lsAddress.length > 0;
    const hasCsrfToken = csrfToken.length > 0;

    let state: ArchiveWatcherState;
    let lastError = this.lastError;
    if (!this.isEnabled()) {
      state = "disabled";
    } else if (!hasLsAddress || !hasCsrfToken) {
      state = "waiting_for_credentials";
    } else if (!normalizedUrl) {
      state = "error";
      lastError = "Invalid non-loopback LS address";
    } else if (this.lastError) {
      state = "error";
    } else {
      state = "active";
    }

    return {
      state,
      has_ls_address: hasLsAddress,
      has_csrf_token: hasCsrfToken,
      ls_address: normalizedUrl,
      last_error: lastError,
      last_success_at: this.lastSuccessAt,
    };
  }

  start(): void {
    this.stopped = false;
    if (this.timer || !this.isEnabled()) {
      return;
    }
    this.timer = setInterval(() => {
      void this.checkOnce();
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    this.recheckPending = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async checkOnce(): Promise<string[]> {
    if (this.stopped || this.inFlight) {
      return [];
    }
    const { lsAddress, csrfToken } = this.resolveCredentials();
    if (!lsAddress || !csrfToken) {
      this.emitDiagnosticOnce(
        "waiting_for_credentials",
        "Waiting for ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN; archived conversations will not be auto-closed until credentials are provided.",
      );
      return [];
    }
    const normalizedUrl = normalizeLoopbackLsUrl(lsAddress);
    if (!normalizedUrl) {
      const error = "Invalid non-loopback LS address";
      this.lastError = error;
      this.emitDiagnosticOnce(`error:${error}`, `${error}; refusing to send CSRF token.`);
      return [];
    }
    const uniqueIds = Array.from(
      new Set(
        this.getConversationIds()
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    );
    if (uniqueIds.length === 0) {
      return [];
    }

    const gen = this.connectionGen;
    this.inFlight = true;
    const archivedIds: string[] = [];
    let cycleError: string | null = null;
    let sawSuccess = false;
    try {
      for (const conversationId of uniqueIds) {
        if (this.stopped || this.connectionGen !== gen) break;
        const result = await fetchConversationArchivedResult(conversationId, {
          lsAddress: normalizedUrl,
          csrfToken,
          timeoutMs: this.requestTimeoutMs,
          fetchImpl: this.fetchImpl,
        });
        if (this.stopped || this.connectionGen !== gen) break;
        if (result.ok) {
          sawSuccess = true;
          this.lastSuccessAt = new Date().toISOString();
          this.confirmed.add(conversationId);
          if (!result.archived) continue;
        } else if (result.kind !== "deleted" || !this.confirmed.has(conversationId)) {
          if (result.kind !== "deleted" && result.kind !== "not_found") {
            cycleError ??= result.error;
          }
          continue;
        }
        try {
          await this.onConversationArchived(conversationId);
          this.confirmed.delete(conversationId);
          archivedIds.push(conversationId);
        } catch {
          // Best-effort per conversation so one failure does not stall cleanup of others.
        }
      }
      if (!this.stopped && this.connectionGen === gen) {
        if (cycleError !== null) {
          this.lastError = cycleError;
          this.emitDiagnosticOnce(`error:${cycleError}`, cycleError);
        } else if (sawSuccess) {
          this.lastError = null;
          this.lastDiagnosticKey = null;
        }
      }
      return archivedIds;
    } finally {
      this.inFlight = false;
      if (!this.stopped && this.recheckPending && this.isEnabled()) {
        this.recheckPending = false;
        void this.checkOnce();
      }
    }
  }
}
