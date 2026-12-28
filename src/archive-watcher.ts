export const DEFAULT_ARCHIVE_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_ARCHIVE_REQUEST_TIMEOUT_MS = 3_000;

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

export async function fetchConversationArchived(
  conversationId: string,
  options: FetchConversationArchivedOptions,
): Promise<boolean> {
  const lsAddress = options.lsAddress.trim().replace(/\/+$/, "");
  const csrfToken = options.csrfToken.trim();
  if (!conversationId || !lsAddress || !csrfToken) {
    return false;
  }

  const baseUrl =
    lsAddress.startsWith("http://") || lsAddress.startsWith("https://")
      ? lsAddress
      : `http://${lsAddress}`;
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
    if (!res.ok) {
      return false;
    }
    const payload = (await res.json()) as {
      annotations?: { archived?: unknown };
    };
    return payload?.annotations?.archived === true;
  } catch {
    return false;
  }
}

export interface ConversationArchiveWatcherOptions {
  getConversationIds: () => string[];
  onConversationArchived: (conversationId: string) => void | Promise<void>;
  intervalMs?: number;
  requestTimeoutMs?: number;
  getLsAddress?: () => string;
  getCsrfToken?: () => string;
  fetchImpl?: typeof fetch;
}

export class ConversationArchiveWatcher {
  private readonly getConversationIds: () => string[];
  private readonly onConversationArchived: (conversationId: string) => void | Promise<void>;
  private readonly intervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly getLsAddress: () => string;
  private readonly getCsrfToken: () => string;
  private readonly fetchImpl?: typeof fetch;
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private stopped = false;

  constructor(options: ConversationArchiveWatcherOptions) {
    this.getConversationIds = options.getConversationIds;
    this.onConversationArchived = options.onConversationArchived;
    this.intervalMs = resolveArchivePollIntervalMs(
      options.intervalMs,
      process.env.TETHER_ARCHIVE_POLL_MS,
    );
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_ARCHIVE_REQUEST_TIMEOUT_MS;
    this.getLsAddress =
      options.getLsAddress ?? (() => process.env.ANTIGRAVITY_LS_ADDRESS?.trim() ?? "");
    this.getCsrfToken =
      options.getCsrfToken ?? (() => process.env.ANTIGRAVITY_CSRF_TOKEN?.trim() ?? "");
    this.fetchImpl = options.fetchImpl;
  }

  start(): void {
    this.stopped = false;
    if (this.timer || this.intervalMs <= 0) {
      return;
    }
    this.timer = setInterval(() => {
      void this.checkOnce();
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async checkOnce(): Promise<string[]> {
    if (this.stopped || this.inFlight) {
      return [];
    }
    const lsAddress = this.getLsAddress().trim();
    const csrfToken = this.getCsrfToken().trim();
    if (!lsAddress || !csrfToken) {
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

    this.inFlight = true;
    const archivedIds: string[] = [];
    try {
      for (const conversationId of uniqueIds) {
        if (this.stopped) break;
        const archived = await fetchConversationArchived(conversationId, {
          lsAddress,
          csrfToken,
          timeoutMs: this.requestTimeoutMs,
          fetchImpl: this.fetchImpl,
        });
        if (!archived || this.stopped) continue;
        try {
          await this.onConversationArchived(conversationId);
          archivedIds.push(conversationId);
        } catch {
          // Best-effort per conversation so one failure does not stall cleanup of others.
        }
      }
      return archivedIds;
    } finally {
      this.inFlight = false;
    }
  }
}
