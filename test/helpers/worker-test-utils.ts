import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WorkerManager } from "../../src/workers/worker-manager.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MOCK_ACP = path.resolve(__dirname, "mock-acp-server.ts");
export const WORKER_CTL = path.resolve(__dirname, "..", "..", "bin", "telra-ctl");
export const MCP_BIN = path.resolve(__dirname, "..", "..", "bin", "telra-mcp");
const HOOK = path.resolve(__dirname, "..", "..", "src", "hook.ts");
export const UNHURRIED_HOOK = path.resolve(__dirname, "unhurried-hook.ts");

/** `initialize` capabilities of a host that renders MCP Apps, like the Desktop App. */
export const UI_CAPABILITIES = {
  extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
};

export function createManager(
  overrides: Partial<ConstructorParameters<typeof WorkerManager>[0]> = {},
): WorkerManager {
  return new WorkerManager({
    acpCommand: process.execPath,
    acpArgs: [MOCK_ACP],
    sandbox: false,
    enableLoopbackMcp: true,
    cancelSettleTimeoutMs: 2_000,
    ...overrides,
  });
}

export function waitForStatus(
  manager: WorkerManager,
  workerId: string,
  target: string,
  timeoutMs = 3_000,
): Promise<void> {
  const existing = manager.listWorkers().find((w) => w.worker_id === workerId);
  if (existing?.status === target) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      manager.off("worker_status", onStatus);
      reject(new Error(`Timed out waiting for worker ${workerId} -> ${target}`));
    }, timeoutMs);
    const onStatus = (id: string, status: string) => {
      if (id === workerId && status === target) {
        clearTimeout(timer);
        manager.off("worker_status", onStatus);
        resolve();
      }
    };
    manager.on("worker_status", onStatus);
  });
}

export interface BusToolRpcResponse {
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    tools?: Array<{ name: string }>;
  };
  error?: {
    code?: number;
    message?: string;
  };
}

export interface RpcResponse {
  id?: string | number | null;
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: {
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
  };
  error?: {
    code?: number;
    message?: string;
  };
}

/** A failed tool result's error, which travels as JSON text. */
export function errorOf(
  result: { content?: { text?: string }[] } | undefined,
): { code?: string; message?: string; details?: Record<string, unknown> } | undefined {
  return JSON.parse(result?.content?.[0]?.text ?? "{}").error;
}

export function getErrorInfo(res: RpcResponse | undefined): { code?: string; message: string } {
  assert.ok(res?.result, `expected tool result, got ${JSON.stringify(res)}`);
  assert.equal(res.result.isError, true, `expected isError: true, got ${JSON.stringify(res)}`);
  const err = errorOf(res.result);
  return { code: err?.code, message: err?.message ?? "" };
}

/** Has `workerId` call a telra_bus tool, and returns the reply the mock echoes. */
export async function runBusCall(
  manager: ReturnType<typeof createManager>,
  workerId: string,
  conversationId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<BusToolRpcResponse> {
  // A child's completion notice may still be running a turn.
  await waitForStatus(manager, workerId, "idle");
  await manager.followUpWorker(
    workerId,
    `[BUS_CALL:${toolName}:${JSON.stringify(args)}]`,
    false,
    conversationId,
  );
  await waitForStatus(manager, workerId, "idle");
  // A completion notice may have run a turn after the call, so look past the latest one.
  const result = manager.getWorkerResult(workerId, undefined, conversationId, true);
  const reply = result.final_message.split("\n\n").findLast((turn) => turn.startsWith("{")) ?? "";
  return JSON.parse(reply) as BusToolRpcResponse;
}

export function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Variables of the developer's own session, which a test must set to have. */
const SESSION_VARIABLES = ["ANTIGRAVITY_CONVERSATION_ID", "TELRA_STATE_DIR"];

function childEnv(extraEnv: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of SESSION_VARIABLES) delete env[name];
  return { ...env, ...extraEnv };
}

export function runCtl(
  runtimeDir: string,
  args: string[],
  extraEnv?: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env = childEnv({ TELRA_RUNTIME_DIR: runtimeDir, ...extraEnv });
    const child =
      process.platform === "win32"
        ? spawn(process.execPath, [WORKER_CTL, ...args], { env })
        : spawn(WORKER_CTL, args, { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Runs the PreToolUse hook on `payload`, as Antigravity does before a tool call. */
export function runHook(
  runtimeDir: string,
  payload: unknown,
  extraEnv?: Record<string, string>,
  script = HOOK,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env = childEnv({ TELRA_RUNTIME_DIR: runtimeDir, ...extraEnv });
    const child = execFile(process.execPath, [script], { env }, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout, stderr });
    });
    child.stdin?.end(JSON.stringify(payload));
  });
}

/**
 * The environment for a `telra_workers` stdio server spawned by a test. Without its own
 * runtime directory the server would probe the developer's daemon. Call
 * `removeRuntimeDir` once the server has exited; it keeps a directory given in `extraEnv`.
 */
export function isolatedMcpEnv(extraEnv?: Record<string, string>): {
  env: NodeJS.ProcessEnv;
  removeRuntimeDir: () => void;
} {
  const env = childEnv(extraEnv);
  if (extraEnv?.TELRA_RUNTIME_DIR) return { env, removeRuntimeDir: () => {} };
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-mcp-"));
  env.TELRA_RUNTIME_DIR = runtimeDir;
  return { env, removeRuntimeDir: () => fs.rmSync(runtimeDir, { recursive: true, force: true }) };
}

export function runMcpSession(
  requests: unknown[],
  extraEnv?: Record<string, string>,
): Promise<Array<{ id?: number; result?: unknown }>> {
  return new Promise((resolve, reject) => {
    const { env, removeRuntimeDir } = isolatedMcpEnv(extraEnv);
    const child =
      process.platform === "win32"
        ? spawn(process.execPath, [MCP_BIN], { env })
        : spawn(MCP_BIN, [], { env });
    const out: Array<{ id?: number; result?: unknown }> = [];
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        out.push(JSON.parse(line));
        if (out.length >= requests.length) {
          child.stdin.end();
        }
      }
    });
    // Says why when the server withholds its tools, which the replies alone do not.
    child.stderr.pipe(process.stderr, { end: false });
    child.on("error", reject);
    child.on("close", () => {
      removeRuntimeDir();
      resolve(out);
    });
    for (const r of requests) {
      child.stdin.write(`${JSON.stringify(r)}\n`);
    }
  });
}
