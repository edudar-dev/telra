import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { daemonHttpRequest } from "../../src/daemon/daemon-client.ts";
import { startDaemon } from "../../src/daemon.ts";
import { WorkerError } from "../../src/types.ts";
import type { WorkerRegistry } from "../../src/workers/worker-registry.ts";
import { createManager, MOCK_ACP, waitForStatus } from "../helpers/worker-test-utils.ts";

describe("worker mode enforcement", () => {
  it("rejects spawn without sending prompt when mode cannot be applied and keeps model/thought_level as warnings", async () => {
    const modeRejectScript = `
const fs = require("node:fs");
const readline = require("node:readline");
const logPath = process.env.MODE_TEST_LOG;
const record = (entry) => {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n");
};
const rl = readline.createInterface({ input: process.stdin });
let sessionCount = 0;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    sessionCount += 1;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-" + sessionCount } }) + "\\n");
  } else if (msg.method === "session/set_config_option") {
    const { configId, value } = msg.params || {};
    record({ method: msg.method, sessionId: msg.params?.sessionId, configId, value });
    if (
      (configId === "mode" && value === "plan") ||
      (configId === "model" && value === "unsupported-model") ||
      (configId === "thought_level" && value === "unsupported-effort")
    ) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32602, message: configId + " rejected: " + value },
      }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "session/prompt") {
    record({ method: msg.method, sessionId: msg.params?.sessionId, text: msg.params?.prompt?.[0]?.text || "" });
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params?.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`;
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-mode-test-"));
    const logPath = path.join(logDir, "acp.jsonl");
    const readLog = (): Array<{
      method: string;
      sessionId?: string;
      configId?: string;
      value?: string;
      text?: string;
    }> =>
      fs.existsSync(logPath)
        ? fs
            .readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [];

    const manager = createManager({
      acpCommand: process.execPath,
      acpArgs: ["-e", modeRejectScript],
      acpEnv: { ...process.env, MODE_TEST_LOG: logPath },
    });
    try {
      // 1) Rejected mode at spawn: caller gets MODE_SET_FAILED, prompt is not sent, no worker left behind
      await assert.rejects(
        () =>
          manager.spawnWorker({
            conversation_id: "conv-mode",
            name: "plan-blocked",
            prompt: "must-not-run",
            mode: "plan",
          }),
        (err: unknown) => {
          assert.ok(err instanceof WorkerError);
          assert.equal(err.code, "MODE_SET_FAILED");
          assert.equal(err.statusCode, 502);
          assert.match(err.message, /Failed to set mode="plan"/);
          return true;
        },
      );
      assert.deepEqual(manager.listWorkers("conv-mode"), []);
      assert.equal(manager.pollEvents(undefined, 0, "conv-mode").active_worker_id, null);
      assert.equal(
        readLog().some((e) => e.method === "session/prompt"),
        false,
      );

      // 2) Unsupported model & thought_level remain warnings when mode succeeds
      const spawned = await manager.spawnWorker({
        conversation_id: "conv-mode",
        name: "warn-ok",
        prompt: "run-with-warnings",
        model: "unsupported-model",
        thought_level: "unsupported-effort",
        mode: "accept-edits",
      });
      await waitForStatus(manager, spawned.worker_id, "idle");
      assert.equal(spawned.warnings.length, 2);
      assert.match(spawned.warnings[0] ?? "", /Failed to set model="unsupported-model"/);
      assert.match(spawned.warnings[1] ?? "", /Unsupported thought_level "unsupported-effort"/);
      const summary = manager
        .listWorkers("conv-mode")
        .find((w) => w.worker_id === spawned.worker_id);
      assert.equal(summary?.model, "");
      assert.equal(summary?.thought_level, "");
      assert.equal(summary?.mode, "accept-edits");

      // 3) Rejected mode change on existing worker errors and keeps previously applied mode
      await assert.rejects(
        () => manager.setWorkerConfig(spawned.worker_id, { mode: "plan" }, "conv-mode"),
        (err: unknown) => {
          assert.ok(err instanceof WorkerError);
          assert.equal(err.code, "MODE_SET_FAILED");
          assert.equal(err.statusCode, 502);
          assert.match(err.message, /Failed to set mode="plan"/);
          return true;
        },
      );
      const afterReject = manager
        .listWorkers("conv-mode")
        .find((w) => w.worker_id === spawned.worker_id);
      assert.equal(afterReject?.mode, "accept-edits");
      assert.equal(
        manager.getWorkerResult(spawned.worker_id, undefined, "conv-mode").mode,
        "accept-edits",
      );
      assert.equal(afterReject?.warnings.length, 2);

      // 4) Failed child spawn restores parent as active_worker_id and leaves no phantom child
      await assert.rejects(
        () =>
          manager.spawnWorker({
            conversation_id: "conv-mode",
            parent_worker_id: spawned.worker_id,
            name: "child-plan-blocked",
            prompt: "child-must-not-run",
            mode: "plan",
          }),
        (err: unknown) => err instanceof WorkerError && err.code === "MODE_SET_FAILED",
      );
      assert.equal(manager.listWorkers("conv-mode").length, 1);
      assert.equal(
        manager.pollEvents(undefined, 0, "conv-mode").active_worker_id,
        spawned.worker_id,
      );
      assert.equal(readLog().filter((e) => e.method === "session/prompt").length, 1);
    } finally {
      await manager.shutdown();
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });

  it("fails closed when spawning a child from a parent whose mode has not been applied", async () => {
    const manager = createManager();
    try {
      const parent = await manager.spawnWorker({
        conversation_id: "conv-parent-mode",
        name: "parent-worker",
        prompt: "hello",
        mode: "plan",
      });
      await waitForStatus(manager, parent.worker_id, "idle");

      // Simulate an unapplied mode on the internal WorkerRecord (e.g. concurrent spawn mid-config)
      const { registry } = manager as unknown as { registry: WorkerRegistry };
      const parentRecord = registry.workers.get(parent.worker_id);
      assert.ok(parentRecord);
      parentRecord.mode = "";

      await assert.rejects(
        () =>
          manager.spawnWorker({
            conversation_id: "conv-parent-mode",
            parent_worker_id: parent.worker_id,
            name: "child-worker",
            prompt: "should-not-escalate",
          }),
        (err: unknown) =>
          err instanceof WorkerError && err.code === "MODE_NOT_APPLIED" && err.statusCode === 409,
      );
      assert.equal(manager.listWorkers("conv-parent-mode").length, 1);
    } finally {
      await manager.shutdown();
    }
  });

  it("rejects invalid mode for root workers at spawn, in setWorkerConfig, and over daemon HTTP", async () => {
    const manager = createManager();
    try {
      await assert.rejects(
        () => manager.spawnWorker({ conversation_id: "conv-m", prompt: "hi", mode: "bogus" }),
        (err: unknown) =>
          err instanceof WorkerError &&
          err.code === "INVALID_INPUT" &&
          err.statusCode === 400 &&
          /mode/.test(err.message),
      );
      for (const protoMode of ["toString", "constructor", "__proto__"]) {
        await assert.rejects(
          () => manager.spawnWorker({ conversation_id: "conv-m", prompt: "hi", mode: protoMode }),
          (err: unknown) =>
            err instanceof WorkerError &&
            err.code === "INVALID_INPUT" &&
            err.statusCode === 400 &&
            /mode/.test(err.message),
        );
      }
      assert.equal(manager.listWorkers("conv-m").length, 0);

      const spawned = await manager.spawnWorker({
        conversation_id: "conv-m",
        prompt: "hi",
        mode: "plan",
      });
      await waitForStatus(manager, spawned.worker_id, "idle");

      await assert.rejects(
        () =>
          manager.setWorkerConfig(
            spawned.worker_id,
            { model: "should-not-apply", mode: "toString" },
            "conv-m",
          ),
        (err: unknown) =>
          err instanceof WorkerError &&
          err.code === "INVALID_INPUT" &&
          err.statusCode === 400 &&
          /mode/.test(err.message),
      );

      await assert.rejects(
        () =>
          manager.setWorkerConfig(
            spawned.worker_id,
            { model: "should-not-apply", mode: "bogus" },
            "conv-m",
          ),
        (err: unknown) =>
          err instanceof WorkerError &&
          err.code === "INVALID_INPUT" &&
          err.statusCode === 400 &&
          /mode/.test(err.message),
      );
      const after = manager.listWorkers("conv-m").find((w) => w.worker_id === spawned.worker_id);
      assert.equal(after?.mode, "plan");
      assert.equal(after?.model, "");
    } finally {
      await manager.shutdown();
    }

    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-daemon-mode-"));
    const daemon = await startDaemon({
      runtimeDir,
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      writeRuntimeFile: false,
    });
    try {
      const badSpawn = await daemonHttpRequest<{ error?: { code?: string; message?: string } }>(
        daemon.info,
        "POST",
        "/workers/spawn",
        { conversation_id: "conv-h", prompt: "hi", mode: "bogus" },
      );
      assert.equal(badSpawn.status, 400);
      assert.equal(badSpawn.data.error?.code, "INVALID_INPUT");

      const spawned = await daemon.manager.spawnWorker({
        conversation_id: "conv-h",
        prompt: "hi",
        mode: "default",
      });
      await waitForStatus(daemon.manager, spawned.worker_id, "idle");

      const badCfgStr = await daemonHttpRequest<{ error?: { code?: string; message?: string } }>(
        daemon.info,
        "POST",
        "/workers/config",
        { conversation_id: "conv-h", worker_id: spawned.worker_id, mode: "bogus" },
      );
      assert.equal(badCfgStr.status, 400);
      assert.equal(badCfgStr.data.error?.code, "INVALID_INPUT");

      const badCfgType = await daemonHttpRequest<{ error?: { code?: string; message?: string } }>(
        daemon.info,
        "POST",
        "/workers/config",
        { conversation_id: "conv-h", worker_id: spawned.worker_id, mode: 123 },
      );
      assert.equal(badCfgType.status, 400);
      assert.equal(badCfgType.data.error?.code, "INVALID_INPUT");
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
