import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AcpClient } from "../../src/acp/acp-client.ts";
import { AcpJsonRpcError } from "../../src/acp/acp-messages.ts";
import { WorkerManager } from "../../src/workers/worker-manager.ts";

async function waitForEvent(logPath: string, event: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (readEventLog(logPath).some((entry) => entry.event === event)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for "${event}" event in ${logPath}`);
}

function createSlowInitServerScript(logPath: string, delayMs: number): string {
  return `
const fs = require("node:fs");
const readline = require("node:readline");
const logPath = ${JSON.stringify(logPath)};
const delayMs = ${delayMs};
const mode = process.env.TEST_INIT_MODE ?? "ok";
let sessionNum = 0;

function record(event) {
  fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...event }) + "\\n");
}

record({ event: "start" });

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    record({ event: "initialize", id: msg.id });
    const count = fs.readFileSync(logPath, "utf8")
      .trim()
      .split("\\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.event === "initialize").length;
    if (mode === "hold-first" && count === 1) {
      return;
    }
    setTimeout(() => {
      if (mode === "fail-first-rpc" && count === 1) {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: "init failed once" },
        }) + "\\n");
        return;
      }
      if (mode === "exit-first" && count === 1) {
        process.exit(1);
      }
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: 1 },
      }) + "\\n");
    }, delayMs);
  } else if (msg.method === "session/new") {
    sessionNum += 1;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sess-" + sessionNum },
    }) + "\\n");
  } else if (msg.method === "session/set_config_option") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { ok: true },
    }) + "\\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    }) + "\\n");
  }
});
`;
}

function readEventLog(logPath: string): Array<{ pid: number; event: string; id?: number }> {
  if (!fs.existsSync(logPath)) return [];
  const raw = fs.readFileSync(logPath, "utf8").trim();
  if (!raw) return [];
  return raw.split("\n").map((line) => JSON.parse(line));
}

describe("AcpClient concurrent ensureStarted()", () => {
  it("shares a single process start and initialize across concurrent ensureStarted() calls", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-acp-init-"));
    const logPath = path.join(tmpDir, "events.jsonl");
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", createSlowInitServerScript(logPath, 150)],
    });

    try {
      await Promise.all([client.ensureStarted(), client.ensureStarted(), client.ensureStarted()]);

      const events = readEventLog(logPath);
      const starts = events.filter((e) => e.event === "start");
      const inits = events.filter((e) => e.event === "initialize");
      assert.equal(starts.length, 1);
      assert.equal(inits.length, 1);
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("sends a single initialize across concurrent WorkerManager.spawnWorker() calls", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-acp-spawn-"));
    const logPath = path.join(tmpDir, "events.jsonl");
    const manager = new WorkerManager({
      acpCommand: process.execPath,
      acpArgs: ["-e", createSlowInitServerScript(logPath, 150)],
      sandbox: false,
      enableLoopbackMcp: false,
    });

    try {
      await manager.start();
      const spawned = await Promise.all([
        manager.spawnWorker({ name: "w1", prompt: "hi 1" }),
        manager.spawnWorker({ name: "w2", prompt: "hi 2" }),
        manager.spawnWorker({ name: "w3", prompt: "hi 3" }),
      ]);
      assert.equal(spawned.length, 3);

      const events = readEventLog(logPath);
      const starts = events.filter((e) => e.event === "start");
      const inits = events.filter((e) => e.event === "initialize");
      assert.equal(starts.length, 1);
      assert.equal(inits.length, 1);
    } finally {
      await manager.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects all waiting callers when initialize returns an error and allows retry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-acp-init-rpc-err-"));
    const logPath = path.join(tmpDir, "events.jsonl");
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", createSlowInitServerScript(logPath, 100)],
      env: { ...process.env, TEST_INIT_MODE: "fail-first-rpc" },
    });

    try {
      const results = await Promise.allSettled([
        client.ensureStarted(),
        client.ensureStarted(),
        client.ensureStarted(),
      ]);
      for (const result of results) {
        assert.equal(result.status, "rejected");
        assert.ok(result.reason instanceof AcpJsonRpcError);
        assert.equal(result.reason.message, "init failed once");
      }

      let events = readEventLog(logPath);
      assert.equal(events.filter((e) => e.event === "start").length, 1);
      assert.equal(events.filter((e) => e.event === "initialize").length, 1);

      await client.ensureStarted();

      events = readEventLog(logPath);
      assert.equal(events.filter((e) => e.event === "start").length, 1);
      assert.equal(events.filter((e) => e.event === "initialize").length, 2);
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects all waiting callers when the process exits during initialize and respawns on retry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-acp-init-exit-"));
    const logPath = path.join(tmpDir, "events.jsonl");
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", createSlowInitServerScript(logPath, 100)],
      env: { ...process.env, TEST_INIT_MODE: "exit-first" },
    });

    try {
      const results = await Promise.allSettled([
        client.ensureStarted(),
        client.ensureStarted(),
        client.ensureStarted(),
      ]);
      for (const result of results) {
        assert.equal(result.status, "rejected");
        assert.match(String(result.reason), /ACP process exited/);
      }

      let events = readEventLog(logPath);
      assert.equal(events.filter((e) => e.event === "start").length, 1);
      assert.equal(events.filter((e) => e.event === "initialize").length, 1);

      await client.ensureStarted();

      events = readEventLog(logPath);
      const starts = events.filter((e) => e.event === "start");
      assert.equal(starts.length, 2);
      assert.notEqual(starts[0]?.pid, starts[1]?.pid);
      assert.equal(events.filter((e) => e.event === "initialize").length, 2);
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects all waiting callers when spawn fails and clears dead process state for retry", async () => {
    const client = new AcpClient({
      command: path.join(os.tmpdir(), `telra-missing-binary-${process.pid}-${Date.now()}`),
      args: ["acp"],
    });

    try {
      const first = await Promise.allSettled([
        client.ensureStarted(),
        client.ensureStarted(),
        client.ensureStarted(),
      ]);
      for (const result of first) {
        assert.equal(result.status, "rejected");
        assert.match(String(result.reason), /ENOENT/);
      }
      assert.equal(client.isAlive, false);

      const second = await client.ensureStarted().then(
        () => null,
        (err: unknown) => err,
      );
      assert.match(String(second), /ENOENT/);
      assert.equal(client.isAlive, false);
    } finally {
      await client.close();
    }
  });

  it("does not join a closing start promise after close()", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-acp-init-close-"));
    const logPath = path.join(tmpDir, "events.jsonl");
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", createSlowInitServerScript(logPath, 150)],
      env: { ...process.env, TEST_INIT_MODE: "hold-first" },
    });

    try {
      const first = client.ensureStarted();
      await waitForEvent(logPath, "initialize");
      const closePromise = client.close();
      const second = client.ensureStarted();

      await Promise.all([assert.rejects(first, /ACP client closed/), closePromise, second]);

      const events = readEventLog(logPath);
      const starts = events.filter((e) => e.event === "start");
      assert.equal(starts.length, 2);
      assert.notEqual(starts[0]?.pid, starts[1]?.pid);
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
