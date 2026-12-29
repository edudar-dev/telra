import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AcpTimeoutError } from "../src/acp-client.ts";
import { startDaemon } from "../src/daemon.ts";
import { daemonHttpRequest } from "../src/runtime.ts";

const SLOW_SPAWN_ACP_SCRIPT = `
const fs = require("node:fs");
const readline = require("node:readline");
const promptLogPath = process.argv[1];
const newDelayMs = Number(process.argv[2] || "0");
const configDelayMs = Number(process.argv[3] || "0");
const hangNew = process.argv[4] === "hang-new";
const hangConfig = process.argv[5] === "hang-config";
let nextSession = 1;

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    const isWarmup = nextSession === 1 && process.argv[6] === "warmup-first";
    if (!isWarmup) {
      fs.appendFileSync(promptLogPath + ".new", JSON.stringify(msg.params) + "\\n");
    }
    if (!isWarmup && hangNew) return;
    const sessionId = "slow-sess-" + nextSession++;
    const reply = () => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId } }) + "\\n");
    };
    if (!isWarmup && newDelayMs > 0) setTimeout(reply, newDelayMs);
    else reply();
    return;
  }
  if (msg.method === "session/set_config_option") {
    const isWarmup = msg.params.sessionId === "slow-sess-1" && process.argv[6] === "warmup-first";
    if (!isWarmup && hangConfig) return;
    const reply = () => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n");
    };
    if (!isWarmup && configDelayMs > 0) setTimeout(reply, configDelayMs);
    else reply();
    return;
  }
  if (msg.method === "session/prompt") {
    const isWarmup = msg.params.sessionId === "slow-sess-1" && process.argv[6] === "warmup-first";
    if (!isWarmup) {
      fs.appendFileSync(promptLogPath, JSON.stringify(msg.params) + "\\n");
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ran" } },
      },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`;

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function readPromptLog(promptLogPath: string): string[] {
  if (!fs.existsSync(promptLogPath)) return [];
  return fs
    .readFileSync(promptLogPath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

describe("spawn_worker timeouts and disconnect cancellation", () => {
  it("cancels spawn when session/new is slower than the HTTP request timeout", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-slow-new-"));
    const runtimeDir = path.join(tmpDir, "rt");
    const promptLogPath = path.join(tmpDir, "prompts.log");
    const daemon = await startDaemon({
      runtimeDir,
      transport: "unix",
      acpCommand: process.execPath,
      acpArgs: ["-e", SLOW_SPAWN_ACP_SCRIPT, promptLogPath, "400", "0", "", "", "warmup-first"],
      acpRequestTimeoutMs: 2_000,
      sandbox: false,
      enableLoopbackMcp: false,
    });

    try {
      // Warm up the ACP child process so the timeout below hits session/new, not initialize.
      await daemon.manager.spawnWorker({ conversation_id: "conv-warmup", prompt: "warmup" });

      await assert.rejects(
        () =>
          daemonHttpRequest(
            daemon.info,
            "POST",
            "/workers/spawn",
            {
              conversation_id: "conv-slow-new",
              name: "slow-worker",
              prompt: "should-not-run",
            },
            150,
          ),
        /Daemon request timed out after 150ms: POST \/workers\/spawn/,
      );

      // Wait well past the 400ms session/new response to ensure no late worker starts.
      await delay(550);

      assert.equal(readPromptLog(`${promptLogPath}.new`).length, 1);
      assert.deepEqual(daemon.manager.listWorkers("conv-slow-new", { strict: true }), []);
      assert.deepEqual(readPromptLog(promptLogPath), []);
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rolls back spawn when setConfigOption is slower than the HTTP request timeout", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-slow-cfg-"));
    const runtimeDir = path.join(tmpDir, "rt");
    const promptLogPath = path.join(tmpDir, "prompts.log");
    const daemon = await startDaemon({
      runtimeDir,
      transport: "unix",
      acpCommand: process.execPath,
      acpArgs: ["-e", SLOW_SPAWN_ACP_SCRIPT, promptLogPath, "0", "400", "", "", "warmup-first"],
      acpRequestTimeoutMs: 2_000,
      sandbox: false,
      enableLoopbackMcp: false,
    });

    try {
      // Warm up the ACP child process so the timeout hits session/set_config_option.
      await daemon.manager.spawnWorker({ conversation_id: "conv-warmup", prompt: "warmup" });

      await assert.rejects(
        () =>
          daemonHttpRequest(
            daemon.info,
            "POST",
            "/workers/spawn",
            {
              conversation_id: "conv-slow-cfg",
              name: "slow-cfg-worker",
              model: "gemini-4-neon",
              prompt: "should-not-run",
            },
            150,
          ),
        /Daemon request timed out after 150ms: POST \/workers\/spawn/,
      );

      await delay(550);

      assert.equal(readPromptLog(`${promptLogPath}.new`).length, 1);
      assert.deepEqual(daemon.manager.listWorkers("conv-slow-cfg", { strict: true }), []);
      assert.equal(daemon.manager.pollEvents(undefined, 0, "conv-slow-cfg").active_worker_id, null);
      assert.deepEqual(readPromptLog(promptLogPath), []);
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns HTTP 504 ACP_TIMEOUT when session/new never answers", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-hang-new-"));
    const runtimeDir = path.join(tmpDir, "rt");
    const promptLogPath = path.join(tmpDir, "prompts.log");
    const daemon = await startDaemon({
      runtimeDir,
      transport: "unix",
      acpCommand: process.execPath,
      acpArgs: ["-e", SLOW_SPAWN_ACP_SCRIPT, promptLogPath, "0", "0", "hang-new"],
      acpRequestTimeoutMs: 600,
      sandbox: false,
      enableLoopbackMcp: true,
    });

    try {
      const res = await daemonHttpRequest<{ error?: { code?: string; message?: string } }>(
        daemon.info,
        "POST",
        "/workers/spawn",
        {
          conversation_id: "conv-hang-new",
          name: "hung-worker",
          prompt: "should-not-run",
        },
        5_000,
      );
      assert.equal(res.status, 504);
      assert.equal(res.data.error?.code, "ACP_TIMEOUT");
      assert.equal(res.data.error?.message, "ACP request timed out after 600ms: session/new");
      assert.deepEqual(daemon.manager.listWorkers("conv-hang-new", { strict: true }), []);
      assert.deepEqual(readPromptLog(promptLogPath), []);

      // Direct manager call also rejects with AcpTimeoutError instead of hanging.
      await assert.rejects(
        () =>
          daemon.manager.spawnWorker({
            conversation_id: "conv-hang-new",
            name: "hung-direct",
            prompt: "should-not-run",
          }),
        (err: unknown) =>
          err instanceof AcpTimeoutError &&
          err.message === "ACP request timed out after 600ms: session/new",
      );
      assert.equal(readPromptLog(`${promptLogPath}.new`).length, 2);
      assert.deepEqual(daemon.manager.listWorkers("conv-hang-new", { strict: true }), []);
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns HTTP 504 ACP_TIMEOUT and rolls back when setConfigOption never answers", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-hang-cfg-"));
    const runtimeDir = path.join(tmpDir, "rt");
    const promptLogPath = path.join(tmpDir, "prompts.log");
    const daemon = await startDaemon({
      runtimeDir,
      transport: "unix",
      acpCommand: process.execPath,
      acpArgs: ["-e", SLOW_SPAWN_ACP_SCRIPT, promptLogPath, "0", "0", "", "hang-config"],
      acpRequestTimeoutMs: 600,
      sandbox: false,
      enableLoopbackMcp: false,
    });

    try {
      const res = await daemonHttpRequest<{ error?: { code?: string; message?: string } }>(
        daemon.info,
        "POST",
        "/workers/spawn",
        {
          conversation_id: "conv-hang-cfg",
          name: "hung-cfg-worker",
          model: "gemini-4-neon",
          prompt: "should-not-run",
        },
        5_000,
      );
      assert.equal(res.status, 504);
      assert.equal(res.data.error?.code, "ACP_TIMEOUT");
      assert.equal(
        res.data.error?.message,
        "ACP request timed out after 600ms: session/set_config_option",
      );
      assert.equal(readPromptLog(`${promptLogPath}.new`).length, 1);
      assert.deepEqual(daemon.manager.listWorkers("conv-hang-cfg", { strict: true }), []);
      assert.deepEqual(readPromptLog(promptLogPath), []);
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("completes spawn cleanly when session/new is slow but within both timeouts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-slow-ok-"));
    const runtimeDir = path.join(tmpDir, "rt");
    const promptLogPath = path.join(tmpDir, "prompts.log");
    const daemon = await startDaemon({
      runtimeDir,
      transport: "unix",
      acpCommand: process.execPath,
      acpArgs: ["-e", SLOW_SPAWN_ACP_SCRIPT, promptLogPath, "300", "0"],
      acpRequestTimeoutMs: 2_000,
      sandbox: false,
      enableLoopbackMcp: false,
    });

    try {
      const res = await daemonHttpRequest<{ worker_id?: string; conversation_id?: string }>(
        daemon.info,
        "POST",
        "/workers/spawn",
        {
          conversation_id: "conv-slow-ok",
          name: "slow-ok-worker",
          prompt: "should-run",
        },
        2_000,
      );
      assert.equal(res.status, 200);
      assert.ok(res.data.worker_id);
      assert.equal(res.data.conversation_id, "conv-slow-ok");
      await delay(100);
      assert.equal(readPromptLog(promptLogPath).length, 1);
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
