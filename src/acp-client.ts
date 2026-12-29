import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { PermissionOption } from "./types.ts";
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

export interface AcpClientOptions {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  sandbox?: boolean;
  processPerSession?: boolean;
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

export class AcpClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private pending = new Map<
    string | number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  private initialized = false;
  private startPromise: Promise<void> | null = null;
  private options: AcpClientOptions;
  private closed = false;

  constructor(options: AcpClientOptions = {}) {
    this.options = options;
  }

  get isAlive(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.closed;
  }

  async ensureStarted(): Promise<void> {
    if (this.isAlive && this.initialized) return;
    if (this.startPromise) return this.startPromise;

    const promise = this.startAndInitialize().finally(() => {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    });
    this.startPromise = promise;
    return promise;
  }

  private async startAndInitialize(): Promise<void> {
    if (!this.isAlive) {
      this.spawnProcess();
    }
    await this.initialize();
  }

  private spawnProcess(): void {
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

    const env = this.options.env ?? process.env;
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
      if (this.proc === proc) {
        this.initialized = false;
        const err = new Error(`ACP process exited (code=${code}, signal=${signal})`);
        for (const [, entry] of this.pending) {
          entry.reject(err);
        }
        this.pending.clear();
        this.proc = null;
        this.rl?.close();
        this.rl = null;
      }
      this.options.onExit?.(code, signal);
    });

    proc.on("error", (err) => {
      if (this.proc !== proc) return;
      for (const [, entry] of this.pending) {
        entry.reject(err);
      }
      this.pending.clear();
      if (proc.pid === undefined) {
        this.initialized = false;
        this.proc = null;
        this.rl?.close();
        this.rl = null;
      }
    });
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
      if (!pending) return;
      this.pending.delete(msg.id);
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

  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (!this.proc?.stdin.writable) {
      return Promise.reject(new Error("ACP process is not running"));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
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

  async initialize(): Promise<unknown> {
    const proc = this.proc;
    const result = await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: {
        name: "telra",
        version: VERSION,
      },
    });
    if (proc !== null && this.proc === proc) {
      this.initialized = true;
    }
    return result;
  }

  async newSession(params: {
    cwd: string;
    mcpServers?: AcpMcpServerHttp[];
  }): Promise<{ sessionId: string; [key: string]: unknown }> {
    const res = await this.request<{ sessionId: string; [key: string]: unknown }>("session/new", {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
    });
    return res;
  }

  async loadSession(params: {
    sessionId: string;
    cwd: string;
    mcpServers?: AcpMcpServerHttp[];
  }): Promise<unknown> {
    return this.request("session/load", {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
    });
  }

  async setConfigOption(params: {
    sessionId: string;
    configId: string;
    value: string;
  }): Promise<unknown> {
    return this.request("session/set_config_option", {
      sessionId: params.sessionId,
      configId: params.configId,
      value: params.value,
    });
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
    this.startPromise = null;
    const proc = this.proc;
    this.proc = null;
    this.initialized = false;
    const closeErr = new Error("ACP client closed");
    for (const [, entry] of this.pending) {
      entry.reject(closeErr);
    }
    this.pending.clear();
    if (this.rl) {
      this.rl.close();
      this.rl = null;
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

export function pickPermissionOption(
  options: PermissionOption[],
  decision: string,
): { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } } {
  const normalized = decision.trim().toLowerCase();

  if (normalized === "cancel" || normalized === "cancelled") {
    return { outcome: { outcome: "cancelled" } };
  }

  const exact = options.find((o) => o.optionId === decision);
  if (exact) {
    return { outcome: { outcome: "selected", optionId: exact.optionId } };
  }

  if (normalized === "allow_always" || normalized === "always") {
    const opt =
      options.find((o) => o.kind === "allow_always") ??
      options.find((o) => o.kind === "allow_once") ??
      options.find((o) => /allow/i.test(o.optionId) || /allow/i.test(o.name ?? ""));
    return opt
      ? { outcome: { outcome: "selected", optionId: opt.optionId } }
      : { outcome: { outcome: "selected", optionId: "allow_always" } };
  }

  if (normalized === "allow" || normalized === "approve" || normalized === "yes") {
    const opt =
      options.find((o) => o.kind === "allow_once") ??
      options.find((o) => o.kind === "allow_always") ??
      options.find((o) => /allow|approve/i.test(o.optionId) || /allow|approve/i.test(o.name ?? ""));
    return opt
      ? { outcome: { outcome: "selected", optionId: opt.optionId } }
      : { outcome: { outcome: "selected", optionId: "allow_once" } };
  }

  // deny / reject
  const rejectOpt =
    options.find((o) => o.kind === "reject_once") ??
    options.find((o) => o.kind === "reject_always") ??
    options.find((o) => /reject|deny/i.test(o.optionId) || /reject|deny/i.test(o.name ?? ""));
  if (rejectOpt) {
    return { outcome: { outcome: "selected", optionId: rejectOpt.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}
