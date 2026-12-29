import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { DEFAULT_ACP_REQUEST_TIMEOUT_MS, type PermissionOption } from "./types.ts";
import { VERSION } from "./version.ts";

export interface ResolvedSpawnCommand {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

function defaultIsFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function quoteCmdArg(arg: string): string {
  if (/[\r\n]/.test(arg)) {
    throw new Error("Refusing to pass newline argument to Windows command wrapper");
  }
  if (!arg) return '""';
  // Note: double quotes do not prevent %VAR% expansion in cmd.exe.
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
  const escaped = arg.replace(/(\\+)(?="|$)/g, "$1$1").replace(/"/g, '""');
  return `"${escaped}"`;
}

/**
 * Resolve bare commands and `.cmd`/`.bat` shims on Windows without `shell: true`.
 * Node's `spawn()` does not search `PATHEXT` for batch wrappers and rejects direct
 * `.cmd`/`.bat` execution after CVE-2024-27980.
 */
export function resolveSpawnCommand(
  command: string,
  args: string[],
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    isFile?: (candidate: string) => boolean;
  } = {},
): ResolvedSpawnCommand {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { command, args };
  }
  const env = options.env ?? process.env;
  const isFile = options.isFile ?? defaultIsFile;
  const hasDir = command.includes("\\") || command.includes("/");
  const hasExt = path.win32.extname(command) !== "";
  let resolved = command;

  if (!hasExt) {
    const pathext = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .map((ext) => ext.trim())
      .filter(Boolean);
    if (hasDir) {
      for (const ext of pathext) {
        const candidate = `${command}${ext}`;
        if (isFile(candidate)) {
          resolved = candidate;
          break;
        }
      }
    } else {
      const pathValue = env.PATH ?? env.Path ?? "";
      const dirs = pathValue
        .split(";")
        .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
        .filter(Boolean);
      outer: for (const dir of dirs) {
        for (const ext of pathext) {
          const candidate = path.win32.join(dir, `${command}${ext}`);
          if (isFile(candidate)) {
            resolved = candidate;
            break outer;
          }
        }
      }
    }
  }

  const ext = path.win32.extname(resolved).toLowerCase();
  if (ext === ".cmd" || ext === ".bat") {
    const comspec = env.ComSpec ?? env.COMSPEC ?? "cmd.exe";
    const line = [quoteCmdArg(resolved), ...args.map(quoteCmdArg)].join(" ");
    return {
      command: comspec,
      args: ["/d", "/s", "/c", `"${line}"`],
      windowsVerbatimArguments: true,
    };
  }

  return { command: resolved, args };
}

// Antigravity sets these for whatever launched the daemon. The first two let a command
// call its local service, which only the daemon may do; the third names the
// conversation that happened to start the daemon, which is wrong for any other.
const DAEMON_ONLY_VARIABLES = new Set([
  "ANTIGRAVITY_CSRF_TOKEN",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_CONVERSATION_ID",
]);

/**
 * The environment an `agy acp` process starts with: `env` without the variables that
 * are only the daemon's. Windows matches the names regardless of case.
 */
export function agentEnvironment(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !DAEMON_ONLY_VARIABLES.has(platform === "win32" ? name.toUpperCase() : name),
    ),
  );
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface AcpRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AcpClientOptions {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  sandbox?: boolean;
  processPerSession?: boolean;
  requestTimeoutMs?: number;
  onSessionUpdate?: (params: Record<string, unknown>) => void;
  onPermissionRequest?: (
    id: string | number,
    params: Record<string, unknown>,
  ) => Promise<{ outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }>;
  onStderr?: (line: string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export interface AcpMcpServerHttp {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface AcpPromptResult {
  stopReason?: string;
  [key: string]: unknown;
}

export class AcpJsonRpcError extends Error {
  code: number;
  data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpJsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export class AcpTimeoutError extends Error {
  code = "ACP_TIMEOUT";
  method: string;
  timeoutMs: number;

  constructor(method: string, timeoutMs: number) {
    super(`ACP request timed out after ${timeoutMs}ms: ${method}`);
    this.name = "AcpTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

function toAbortError(signal: AbortSignal, method: string): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason.trim()) return new Error(reason.trim());
  return new Error(`ACP request aborted: ${method}`);
}

export class AcpClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private pending = new Map<
    string | number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      cleanup: () => void;
      proc: ChildProcessWithoutNullStreams;
    }
  >();
  private initialized = false;
  private startPromise: Promise<void> | null = null;
  private options: AcpClientOptions;
  private closed = false;

  constructor(options: AcpClientOptions = {}) {
    this.options = options;
  }

  /** The running ACP process, which every worker's subprocess descends from. */
  get pid(): number | null {
    return this.proc?.pid ?? null;
  }

  get isAlive(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.closed;
  }

  async ensureStarted(): Promise<void> {
    if (this.isAlive && this.initialized) return;
    if (this.startPromise !== null) {
      await this.startPromise;
      return;
    }

    const promise = this.startInternal();
    this.startPromise = promise;
    try {
      await promise;
    } finally {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    }
  }

  private async startInternal(): Promise<void> {
    if (this.isAlive && this.initialized) return;
    if (this.isAlive && !this.initialized) {
      await this.initialize();
      return;
    }

    this.closed = false;
    const command = this.options.command ?? process.env.AGY_ACP_BIN ?? "agy";
    const baseArgs = this.options.args ? [...this.options.args] : ["acp"];
    if (!this.options.args) {
      if (this.options.sandbox !== false) {
        baseArgs.push("--sandbox");
      }
      if (this.options.processPerSession) {
        baseArgs.push("--process-per-session");
      }
    }

    const env = agentEnvironment(this.options.env ?? process.env);
    const target = resolveSpawnCommand(command, baseArgs, { env });
    const proc = spawn(target.command, target.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      cwd: this.options.cwd,
      windowsHide: true,
      windowsVerbatimArguments: target.windowsVerbatimArguments,
    });
    this.proc = proc;

    const rl = readline.createInterface({ input: proc.stdout });
    this.rl = rl;
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      this.handleLine(trimmed, proc);
    });

    const stderrRl = readline.createInterface({ input: proc.stderr });
    stderrRl.on("line", (line) => {
      this.options.onStderr?.(line);
    });

    proc.on("exit", (code, signal) => {
      const err = new Error(`ACP process exited (code=${code}, signal=${signal})`);
      this.rejectPendingForProcess(proc, err);
      if (this.proc === proc) {
        this.initialized = false;
        this.startPromise = null;
        this.proc = null;
        this.rl?.close();
        this.rl = null;
        this.options.onExit?.(code, signal);
      }
    });

    proc.on("error", (err) => {
      this.rejectPendingForProcess(proc, err);
      if (this.proc === proc && proc.pid === undefined) {
        this.initialized = false;
        this.startPromise = null;
        this.proc = null;
        this.rl?.close();
        this.rl = null;
      }
    });

    await this.initialize();
  }

  private rejectPendingForProcess(proc: ChildProcessWithoutNullStreams, err: Error): void {
    for (const [id, entry] of Array.from(this.pending.entries())) {
      if (entry.proc === proc) {
        this.pending.delete(id);
        entry.cleanup();
        entry.reject(err);
      }
    }
  }

  private terminateProcess(proc: ChildProcessWithoutNullStreams): void {
    if (this.proc === proc) {
      this.initialized = false;
      this.startPromise = null;
      this.proc = null;
      if (this.rl) {
        this.rl.close();
        this.rl = null;
      }
    }
    if (proc.exitCode === null) {
      try {
        proc.stdin.end();
      } catch {
        // Ignore.
      }
      try {
        proc.kill("SIGTERM");
      } catch {
        // Ignore.
      }
    }
  }

  private withDefaultTimeout(options?: AcpRequestOptions): AcpRequestOptions {
    return {
      ...options,
      timeoutMs:
        options?.timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_ACP_REQUEST_TIMEOUT_MS,
    };
  }

  private handleLine(line: string, sourceProc: ChildProcessWithoutNullStreams): void {
    let msg: Partial<JsonRpcRequest & JsonRpcResponse>;
    try {
      msg = JSON.parse(line) as Partial<JsonRpcRequest & JsonRpcResponse>;
    } catch {
      this.options.onStderr?.(`[acp non-json] ${line}`);
      return;
    }

    // Response to our outgoing request
    if (msg.id !== undefined && msg.method === undefined) {
      const pending = this.pending.get(msg.id);
      if (!pending || pending.proc !== sourceProc) return;
      this.pending.delete(msg.id);
      pending.cleanup();
      if (msg.error) {
        pending.reject(new AcpJsonRpcError(msg.error.code, msg.error.message, msg.error.data));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Incoming notification from ACP server
    if (msg.method === "session/update" && msg.params) {
      this.options.onSessionUpdate?.(msg.params);
      return;
    }

    // Incoming request from ACP server (e.g., session/request_permission)
    if (msg.method === "session/request_permission" && msg.id !== undefined && msg.params) {
      const requestId = msg.id;
      const params = msg.params;
      if (this.options.onPermissionRequest) {
        this.options
          .onPermissionRequest(requestId, params)
          .then((result) => {
            this.trySendRaw({ jsonrpc: "2.0", id: requestId, result }, sourceProc);
          })
          .catch((err: unknown) => {
            this.trySendRaw(
              {
                jsonrpc: "2.0",
                id: requestId,
                error: {
                  code: -32603,
                  message: err instanceof Error ? err.message : String(err),
                },
              },
              sourceProc,
            );
          });
      } else {
        this.trySendRaw(
          {
            jsonrpc: "2.0",
            id: requestId,
            result: { outcome: { outcome: "cancelled" } },
          },
          sourceProc,
        );
      }
      return;
    }

    // Unknown incoming request: reply method not found
    if (msg.method && msg.id !== undefined) {
      this.trySendRaw(
        {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        },
        sourceProc,
      );
    }
  }

  sendPermissionResponse(
    requestId: string | number,
    result: { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } },
  ): void {
    this.sendRaw({ jsonrpc: "2.0", id: requestId, result });
  }

  private trySendRaw(payload: unknown, expectedProc?: ChildProcessWithoutNullStreams): boolean {
    if (expectedProc !== undefined && this.proc !== expectedProc) {
      return false;
    }
    if (!this.proc?.stdin.writable) {
      return false;
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  }

  private sendRaw(payload: unknown): void {
    if (!this.trySendRaw(payload)) {
      throw new Error("ACP process stdin is not writable");
    }
  }

  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: AcpRequestOptions,
  ): Promise<T> {
    if (options?.signal?.aborted) {
      return Promise.reject(toAbortError(options.signal, method));
    }
    const proc = this.proc;
    if (!proc?.stdin.writable) {
      return Promise.reject(new Error("ACP process is not running"));
    }
    const id = this.nextId++;
    const timeoutMs =
      typeof options?.timeoutMs === "number" &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : undefined;
    const signal = options?.signal;

    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanup();
        entry.reject(toAbortError(signal as AbortSignal, method));
      };
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          entry.cleanup();
          entry.reject(new AcpTimeoutError(method, timeoutMs));
        }, timeoutMs);
      }
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        cleanup,
        proc,
      });
      try {
        this.sendRaw({
          jsonrpc: "2.0",
          id,
          method,
          ...(params ? { params } : {}),
        });
      } catch (err) {
        this.pending.delete(id);
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (!this.proc?.stdin.writable) return;
    this.sendRaw({
      jsonrpc: "2.0",
      method,
      ...(params ? { params } : {}),
    });
  }

  async initialize(options?: AcpRequestOptions): Promise<unknown> {
    const proc = this.proc;
    try {
      const result = await this.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: {
            name: "telra",
            version: VERSION,
          },
        },
        this.withDefaultTimeout(options),
      );
      if (proc !== null && this.proc === proc) {
        this.initialized = true;
      }
      return result;
    } catch (err) {
      if (err instanceof AcpTimeoutError && proc && this.proc === proc && !this.initialized) {
        this.rejectPendingForProcess(proc, err);
        this.terminateProcess(proc);
      }
      throw err;
    }
  }

  async newSession(
    params: {
      cwd: string;
      mcpServers?: AcpMcpServerHttp[];
    },
    options?: AcpRequestOptions,
  ): Promise<{ sessionId: string; [key: string]: unknown }> {
    const res = await this.request<{ sessionId: string; [key: string]: unknown }>(
      "session/new",
      {
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
      },
      this.withDefaultTimeout(options),
    );
    return res;
  }

  async loadSession(
    params: {
      sessionId: string;
      cwd: string;
      mcpServers?: AcpMcpServerHttp[];
    },
    options?: AcpRequestOptions,
  ): Promise<unknown> {
    return this.request(
      "session/load",
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
      },
      this.withDefaultTimeout(options),
    );
  }

  async setConfigOption(
    params: {
      sessionId: string;
      configId: string;
      value: string;
    },
    options?: AcpRequestOptions,
  ): Promise<unknown> {
    return this.request(
      "session/set_config_option",
      {
        sessionId: params.sessionId,
        configId: params.configId,
        value: params.value,
      },
      this.withDefaultTimeout(options),
    );
  }

  prompt(params: { sessionId: string; text: string }): Promise<AcpPromptResult> {
    return this.request<AcpPromptResult>("session/prompt", {
      sessionId: params.sessionId,
      prompt: [{ type: "text", text: params.text }],
    });
  }

  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  async close(): Promise<void> {
    this.closed = true;
    const proc = this.proc;
    this.proc = null;
    this.initialized = false;
    this.startPromise = null;
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    if (proc) {
      this.rejectPendingForProcess(proc, new Error("ACP client closed"));
    }
    if (proc && proc.exitCode === null) {
      proc.stdin.end();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            proc.kill("SIGTERM");
          } catch {
            // Ignore.
          }
          resolve();
        }, 500);
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}

const hasOptionId = (o: PermissionOption | null | undefined): o is PermissionOption =>
  Boolean(o && typeof o.optionId === "string" && o.optionId.length > 0);

const isNegativePermissionText = (o: PermissionOption): boolean =>
  /reject|deny|never/i.test(`${o.optionId} ${o.name ?? ""}`);

const isAlwaysPermissionText = (o: PermissionOption): boolean =>
  /always|forever|permanent/i.test(`${o.optionId} ${o.name ?? ""}`);

export function pickPermissionOption(
  options: PermissionOption[],
  decision: string,
): { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } } {
  const validOptions = Array.isArray(options) ? options.filter(hasOptionId) : [];
  const normalized = decision.trim().toLowerCase();

  if (normalized === "cancel" || normalized === "cancelled") {
    return { outcome: { outcome: "cancelled" } };
  }

  const exact = validOptions.find((o) => o.optionId === decision);
  if (exact) {
    return { outcome: { outcome: "selected", optionId: exact.optionId } };
  }

  if (normalized === "allow_always" || normalized === "always") {
    const opt =
      validOptions.find((o) => o.kind === "allow_always") ??
      validOptions.find(
        (o) =>
          !o.kind &&
          isAlwaysPermissionText(o) &&
          /allow|approve/i.test(`${o.optionId} ${o.name ?? ""}`) &&
          !isNegativePermissionText(o),
      );
    return opt
      ? { outcome: { outcome: "selected", optionId: opt.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }

  if (normalized === "allow" || normalized === "approve" || normalized === "yes") {
    const opt =
      validOptions.find((o) => o.kind === "allow_once") ??
      validOptions.find(
        (o) =>
          !o.kind &&
          /allow|approve/i.test(`${o.optionId} ${o.name ?? ""}`) &&
          !isAlwaysPermissionText(o) &&
          !isNegativePermissionText(o),
      );
    return opt
      ? { outcome: { outcome: "selected", optionId: opt.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }

  if (normalized === "deny" || normalized === "reject" || normalized === "no") {
    const rejectOpt =
      validOptions.find((o) => o.kind === "reject_once") ??
      validOptions.find(
        (o) =>
          !o.kind &&
          /reject|deny/i.test(`${o.optionId} ${o.name ?? ""}`) &&
          !isAlwaysPermissionText(o) &&
          !/never/i.test(`${o.optionId} ${o.name ?? ""}`),
      );
    return rejectOpt
      ? { outcome: { outcome: "selected", optionId: rejectOpt.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }

  return { outcome: { outcome: "cancelled" } };
}
