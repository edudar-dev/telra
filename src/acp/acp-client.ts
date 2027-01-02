import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import {
  AcpJsonRpcError,
  AcpTimeoutError,
  type AcpClientOptions,
  type AcpMcpServerHttp,
  type AcpPromptResult,
  type AcpRequestOptions,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./acp-messages.ts";
import { agentProfile } from "./agent-profile.ts";
import { agentEnvironment, checkCodexLogin, resolveSpawnCommand } from "./agent-process.ts";
import { parseHost } from "../daemon/host.ts";
import { DEFAULT_ACP_REQUEST_TIMEOUT_MS } from "../types.ts";
import { VERSION } from "../version.ts";

const CODEX_ADAPTER = "@agentclientprotocol/codex-acp";
const CODEX_ADAPTER_VERSION = "2.18.0";
const CODEX_INSTALL = `Install ${CODEX_ADAPTER}@${CODEX_ADAPTER_VERSION} and put its codex-acp on PATH to run Codex workers.`;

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
  private startGeneration = 0;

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
    const host = parseHost(process.env.TELRA_HOST);
    const { command, args } = agentProfile(host).command(this.options, process.env);
    const env = agentEnvironment(this.options.env ?? process.env);
    const checkCodex = host === "codex" && !this.options.command;
    if (checkCodex) {
      const generation = this.startGeneration;
      await checkCodexLogin(env, this.options.cwd);
      if (generation !== this.startGeneration) throw new Error("ACP client closed");
    }
    const target = resolveSpawnCommand(command, args, { env });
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
      const missingAdapter = checkCodex && (err as NodeJS.ErrnoException).code === "ENOENT";
      this.rejectPendingForProcess(proc, missingAdapter ? new Error(CODEX_INSTALL) : err);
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
      const result = await this.request<{ agentInfo?: { name?: string; version?: string } }>(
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
        if (
          parseHost(process.env.TELRA_HOST) === "codex" &&
          !this.options.command &&
          (result?.agentInfo?.name !== CODEX_ADAPTER ||
            result.agentInfo.version !== CODEX_ADAPTER_VERSION)
        ) {
          this.terminateProcess(proc);
          throw new Error(`Incompatible Codex adapter. ${CODEX_INSTALL}`);
        }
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

  /** Reopens a session an earlier process created, without replaying its history. */
  async resumeSession(
    params: {
      sessionId: string;
      cwd: string;
      mcpServers?: AcpMcpServerHttp[];
    },
    options?: AcpRequestOptions,
  ): Promise<unknown> {
    return this.request(
      "session/resume",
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

  async prompt(params: { sessionId: string; text: string }): Promise<AcpPromptResult> {
    const { sessionId, text } = params;
    const input = { sessionId, prompt: [{ type: "text", text }] };
    return this.request<AcpPromptResult>("session/prompt", input);
  }

  /** An injected steer shares the running prompt. Only Telra owns an idle fallback. */
  async steerCodex(
    { sessionId, text }: { sessionId: string; text: string },
    beginFallback: () => boolean,
  ) {
    const proc = this.proc;
    const result = await this.request<{ outcome: string }>(
      "_session/steering",
      {
        sessionId,
        prompt: [{ type: "text", text }],
        _meta: { steering: { idleBehavior: "promptRequired" } },
      },
      this.withDefaultTimeout(),
    );
    if (result.outcome === "injected") return {};
    if (result.outcome !== "promptRequired") throw new Error("Codex could not steer the worker");
    if (this.proc !== proc || !beginFallback()) return { stopReason: "cancelled" };
    return this.prompt({ sessionId, text });
  }

  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  /** Release Codex's thread and its MCP connections while the daemon stays up. */
  closeSession(sessionId: string): void {
    if (parseHost(process.env.TELRA_HOST) !== "codex" || !this.isAlive) return;
    void this.request("session/close", { sessionId }, this.withDefaultTimeout()).catch((error) => {
      // Revocation and closure are local even if the agent has already gone away.
      this.options.onStderr?.(`Could not close Codex session: ${error}`);
    });
  }

  async close(): Promise<void> {
    this.startGeneration += 1;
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
