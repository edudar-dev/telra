import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getSocketPath, writeRuntimeInfo } from "../../src/daemon/runtime.ts";
import type { RuntimeInfo } from "../../src/types.ts";
import type { WorkerTreeEntry } from "../../src/workers/worker-tree.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.resolve(__dirname, "../../bin/telra-ctl");
const MOCK_TOKEN = "test-ctl-tree-token";
const CLI_TIMEOUT_MS = 10_000;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface MockWorkerResponse {
  status?: number;
  body?: unknown;
}

function runCli(
  args: string[],
  runtimeDir: string,
  extraEnv: Record<string, string | undefined> = {},
): Promise<CliResult> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TELRA_RUNTIME_DIR: runtimeDir,
  };
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  delete env.ANTIGRAVITY_LS_ADDRESS;
  delete env.ANTIGRAVITY_CSRF_TOKEN;
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }

  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI_ENTRY, ...args],
      { env, timeout: CLI_TIMEOUT_MS, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const exitCode = typeof err.code === "number" ? err.code : 1;
        resolve({ code: exitCode, stdout, stderr });
      },
    );
  });
}

function makeWorker(worker_id: string, overrides: Partial<WorkerTreeEntry> = {}): WorkerTreeEntry {
  return {
    worker_id,
    name: overrides.name ?? worker_id,
    status: overrides.status ?? "idle",
    mode: overrides.mode ?? "default",
    model: overrides.model ?? "gemini-helium",
    thought_level: overrides.thought_level ?? "high",
    ...overrides,
  };
}

describe("telra-ctl list --tree", () => {
  let runtimeDir: string;
  let server: http.Server;
  let requestedUrls: string[];
  let workerResponse: MockWorkerResponse;

  beforeEach(async () => {
    runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-ctl-tree-"));
    requestedUrls = [];
    workerResponse = { status: 200, body: { workers: [] } };

    server = http.createServer((req, res) => {
      assert.equal(req.headers.authorization, `Bearer ${MOCK_TOKEN}`);
      const url = req.url ?? "/";
      if (req.method === "GET" && url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "GET" && url.startsWith("/workers")) {
        requestedUrls.push(url);
        res.writeHead(workerResponse.status ?? 200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(workerResponse.body));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });

    let runtimeInfo: RuntimeInfo;
    if (process.platform === "win32") {
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = server.address() as AddressInfo;
      runtimeInfo = {
        transport: "tcp",
        host: "127.0.0.1",
        port: addr.port,
        token: MOCK_TOKEN,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        processPerSession: false,
      };
    } else {
      const socketPath = getSocketPath(runtimeDir);
      await new Promise<void>((resolve) => {
        server.listen(socketPath, () => resolve());
      });
      runtimeInfo = {
        transport: "unix",
        socketPath,
        token: MOCK_TOKEN,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        processPerSession: false,
      };
    }
    writeRuntimeInfo(runtimeInfo, runtimeDir);
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  });

  it("documents [--tree] in --help usage output", async () => {
    const res = await runCli(["--help"], runtimeDir);
    assert.equal(res.code, 0);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /telra-ctl list \[--tree\] \[--conversation-id ID \| --all\]/);
  });

  it("prints an indented hierarchy for nested workers when --tree is passed", async () => {
    workerResponse = {
      body: {
        workers: [
          makeWorker("w-child-2", {
            name: "review",
            parent_worker_id: "w-root",
            depth: 1,
            status: "idle",
            mode: "default",
            model: "gemini-4-neon",
            thought_level: "high",
          }),
          makeWorker("w-grandchild", {
            name: "visual",
            parent_worker_id: "w-child-1",
            depth: 2,
            status: "needs_permission",
            mode: "default",
            model: "gemini-helium",
            thought_level: "medium",
          }),
          makeWorker("w-root", {
            name: "coord",
            depth: 0,
            status: "running",
            mode: "accept-edits",
            model: "gemini-helium",
            thought_level: "high",
          }),
          makeWorker("w-child-1", {
            name: "impl",
            parent_worker_id: "w-root",
            depth: 1,
            status: "running",
            mode: "accept-edits",
            model: "gemini-helium",
            thought_level: "high",
          }),
        ],
      },
    };

    const res = await runCli(["list", "--tree"], runtimeDir);
    assert.equal(res.code, 0);
    assert.equal(res.stderr, "");
    assert.deepEqual(requestedUrls, ["/workers"]);
    assert.equal(
      res.stdout,
      [
        "coord (w-root) [running, accept-edits, gemini-helium/high]",
        "├─ review (w-child-2) [idle, default, gemini-4-neon/high]",
        "└─ impl (w-child-1) [running, accept-edits, gemini-helium/high]",
        "   └─ visual (w-grandchild) [needs_permission, default, gemini-helium/medium]",
        "",
      ].join("\n"),
    );
  });

  it("keeps JSON output unchanged when --tree is omitted", async () => {
    const workers = [
      makeWorker("w-root", { name: "coord", depth: 0 }),
      makeWorker("w-child", { name: "impl", parent_worker_id: "w-root", depth: 1 }),
    ];
    workerResponse = { body: { workers } };

    const res = await runCli(["list"], runtimeDir);
    assert.equal(res.code, 0);
    assert.equal(res.stderr, "");
    assert.deepEqual(requestedUrls, ["/workers"]);
    assert.equal(res.stdout, `${JSON.stringify({ workers })}\n`);
  });

  it("prints a concise message and exits 0 for an empty worker list", async () => {
    workerResponse = { body: { workers: [] } };

    const res = await runCli(["list", "--tree"], runtimeDir);
    assert.equal(res.code, 0);
    assert.equal(res.stderr, "");
    assert.equal(res.stdout, "No workers.\n");
  });

  it("composes --tree with --conversation-id ID and --conversation-id=ID", async () => {
    workerResponse = { body: { workers: [makeWorker("w-1", { name: "alpha" })] } };

    const resSeparate = await runCli(
      ["list", "--conversation-id", "conv-123", "--tree"],
      runtimeDir,
      { ANTIGRAVITY_CONVERSATION_ID: "env-conv" },
    );
    assert.equal(resSeparate.code, 0);
    assert.equal(resSeparate.stdout, "alpha (w-1) [idle, default, gemini-helium/high]\n");

    const resEquals = await runCli(["list", "--tree", "--conversation-id=conv 456"], runtimeDir, {
      ANTIGRAVITY_CONVERSATION_ID: "env-conv",
    });
    assert.equal(resEquals.code, 0);
    assert.equal(resEquals.stdout, "alpha (w-1) [idle, default, gemini-helium/high]\n");

    assert.deepEqual(requestedUrls, [
      "/workers?conversation_id=conv-123",
      "/workers?conversation_id=conv%20456",
    ]);
  });

  it("composes --tree with --all and ignores ANTIGRAVITY_CONVERSATION_ID", async () => {
    workerResponse = { body: { workers: [makeWorker("w-1", { name: "alpha" })] } };

    const res = await runCli(["list", "--tree", "--all"], runtimeDir, {
      ANTIGRAVITY_CONVERSATION_ID: "env-conv",
    });
    assert.equal(res.code, 0);
    assert.equal(res.stderr, "");
    assert.deepEqual(requestedUrls, ["/workers"]);
    assert.equal(res.stdout, "alpha (w-1) [idle, default, gemini-helium/high]\n");
  });

  it("exits non-zero with an error instead of printing No workers. on daemon errors", async () => {
    workerResponse = { status: 500, body: { error: { code: "INTERNAL", message: "boom" } } };

    const res = await runCli(["list", "--tree"], runtimeDir);
    assert.equal(res.code, 1);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /boom/);
  });

  it("exits non-zero with an error on malformed /workers payload with --tree", async () => {
    workerResponse = { status: 200, body: { unexpected: true } };

    const res = await runCli(["list", "--tree"], runtimeDir);
    assert.equal(res.code, 1);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /Invalid \/workers response/);
  });
});
