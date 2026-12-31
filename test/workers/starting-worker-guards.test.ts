import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { WorkerError } from "../../src/types.ts";
import { createManager, delay, waitForStatus } from "../helpers/worker-test-utils.ts";

describe("starting worker guards", () => {
  const GATED_MODE_ACP_SCRIPT = `
const fs = require("node:fs");
const readline = require("node:readline");
const logPath = process.argv[1];
const gatePath = process.argv[2];
const releasePath = process.argv[3];
const failMode = process.argv[4] === "fail";
let nextSession = 1;
const gatedSessionIds = new Set();
const busServers = new Map();

function record(entry) {
  fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n");
}

function waitForRelease(cb) {
  const started = Date.now();
  const check = () => {
    if (fs.existsSync(releasePath) || Date.now() - started > 5000) {
      cb();
      return;
    }
    setTimeout(check, 10);
  };
  check();
}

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
    const sessionId = "sess-" + nextSession++;
    // Session 1 is the sender; gate session 2+.
    if (nextSession > 2) gatedSessionIds.add(sessionId);
    const mcpList = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
    const bus = mcpList.find((s) => s.name.startsWith("telra_bus"));
    if (bus) busServers.set(sessionId, bus);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId } }) + "\\n");
    return;
  }
  if (msg.method === "session/set_config_option") {
    const { sessionId, configId, value } = msg.params;
    const finish = () => {
      record({ method: "session/set_config_option", sessionId, configId, value });
      if (gatedSessionIds.has(sessionId) && configId === "mode" && failMode) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "mode rejected" } }) + "\\n");
        return;
      }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n");
    };
    if (gatedSessionIds.has(sessionId) && configId === "mode") {
      fs.writeFileSync(gatePath, sessionId);
      waitForRelease(finish);
      return;
    }
    finish();
    return;
  }
  if (msg.method === "session/prompt") {
    const { sessionId, prompt } = msg.params;
    const text = (prompt || []).map((p) => p.text || "").join("");
    record({ method: "session/prompt", sessionId, text });
    const busMatch = text.match(/^\\[BUS_CALL:([^:]+):([\\s\\S]*)\\]$/);
    if (busMatch) {
      const bus = busServers.get(sessionId);
      const headers = { "Content-Type": "application/json" };
      for (const h of bus?.headers || []) headers[h.name] = h.value;
      fetch(bus.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 9001,
          method: "tools/call",
          params: { name: busMatch[1], arguments: JSON.parse(busMatch[2]) },
        }),
      })
        .then((res) => res.json())
        .then((rpc) => {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(rpc) } },
            },
          }) + "\\n");
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
        })
        .catch((err) => {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(err) } }) + "\\n");
        });
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + text } },
      },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`;

  interface LogEntry {
    method: string;
    sessionId: string;
    configId?: string;
    value?: string;
    text?: string;
  }

  async function waitForFile(filePath: string, timeoutMs = 3_000): Promise<void> {
    const start = Date.now();
    while (!fs.existsSync(filePath)) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for file: ${filePath}`);
      }
      await delay(10);
    }
  }

  function readEntries(logPath: string): LogEntry[] {
    if (!fs.existsSync(logPath)) return [];
    return fs
      .readFileSync(logPath, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as LogEntry);
  }

  it("queues peer messages and rejects follow-up/steer/config while applyOrderedConfig is in flight", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-start-queue-"));
    const logPath = path.join(tmpDir, "acp.log");
    const gatePath = path.join(tmpDir, "gate");
    const releasePath = path.join(tmpDir, "release");
    const manager = createManager({
      acpArgs: ["-e", GATED_MODE_ACP_SCRIPT, logPath, gatePath, releasePath],
    });
    try {
      const sender = await manager.spawnWorker({
        conversation_id: "conv-start-queue",
        name: "sender",
        mode: "auto",
        prompt: "sender-ready",
      });
      await waitForStatus(manager, sender.worker_id, "idle");

      const spawnPromise = manager.spawnWorker({
        conversation_id: "conv-start-queue",
        name: "target",
        mode: "accept-edits",
        prompt: "initial-task",
      });
      await waitForFile(gatePath);

      const starting = manager
        .listWorkers("conv-start-queue", { strict: true })
        .find((w) => w.name === "target");
      assert.ok(starting);
      assert.equal(starting.status, "starting");

      // Peer message must queue instead of dispatching before mode is applied.
      const peerRes = await manager.handlePostMessage(
        sender.worker_id,
        "target",
        "peer-while-starting",
      );
      assert.equal(peerRes.ok, true);
      assert.equal(peerRes.delivered, "queued");
      assert.equal(peerRes.resolved_worker_id, starting.worker_id);
      assert.equal(peerRes.resolved_name, "target");

      // Follow-up (non-interrupt and interrupt), steer, interrupt and config must reject.
      for (const action of [
        () => manager.followUpWorker(starting.worker_id, "fu-false", false, "conv-start-queue"),
        () => manager.followUpWorker(starting.worker_id, "fu-true", true, "conv-start-queue"),
        () =>
          manager.steerWorker(starting.worker_id, "steer-msg", {
            conversationId: "conv-start-queue",
          }),
        () => manager.interruptWorker(starting.worker_id, "int-prompt", "conv-start-queue"),
        () => manager.interruptWorker(starting.worker_id, undefined, "conv-start-queue"),
        () =>
          manager.setWorkerConfig(
            starting.worker_id,
            { mode: "always-proceed" },
            "conv-start-queue",
          ),
      ]) {
        await assert.rejects(
          action,
          (err: unknown) =>
            err instanceof WorkerError && err.code === "WORKER_STARTING" && err.statusCode === 409,
        );
      }

      // Status must remain "starting" after the rejected calls.
      assert.equal(
        manager.listWorkers("conv-start-queue", { strict: true }).find((w) => w.name === "target")
          ?.status,
        "starting",
      );

      const targetSessionId = fs.readFileSync(gatePath, "utf8").trim();
      assert.equal(
        readEntries(logPath).filter(
          (e) => e.sessionId === targetSessionId && e.method === "session/prompt",
        ).length,
        0,
      );
      const midEvents = manager.pollEvents(starting.worker_id, 0, "conv-start-queue").events;
      assert.equal(
        midEvents.some((e) => e.type === "peer_message" && e.status === "queued"),
        true,
      );
      assert.equal(
        midEvents.some((e) => e.type === "user_prompt" || e.type === "user_steer"),
        false,
      );

      fs.writeFileSync(releasePath, "go");
      const target = await spawnPromise;
      await waitForStatus(manager, target.worker_id, "idle");
      // Wait for the queued peer turn to drain and settle.
      const drainStart = Date.now();
      while (
        readEntries(logPath).filter(
          (e) => e.sessionId === targetSessionId && e.method === "session/prompt",
        ).length < 2
      ) {
        if (Date.now() - drainStart > 3_000) {
          throw new Error("Timed out waiting for queued peer message delivery");
        }
        await delay(10);
      }
      await waitForStatus(manager, target.worker_id, "idle");

      const targetEntries = readEntries(logPath).filter((e) => e.sessionId === targetSessionId);
      assert.equal(targetEntries.length, 3);
      assert.equal(targetEntries[0]?.method, "session/set_config_option");
      assert.equal(targetEntries[0]?.configId, "mode");
      assert.equal(targetEntries[0]?.value, "accept-edits");
      assert.equal(targetEntries[1]?.method, "session/prompt");
      assert.equal(targetEntries[1]?.text, "initial-task");
      assert.equal(targetEntries[2]?.method, "session/prompt");
      assert.match(targetEntries[2]?.text ?? "", /peer-while-starting$/);

      const finalTargetEvents = manager.pollEvents(target.worker_id, 0, "conv-start-queue").events;
      const queuedCard = finalTargetEvents.find(
        (e) => e.type === "peer_message" && e.text === "peer-while-starting",
      );
      assert.equal(queuedCard?.status, "received");
      assert.equal(
        finalTargetEvents.filter((e) => e.type === "peer_message" && e.status === "queued").length,
        0,
      );
      assert.ok(
        finalTargetEvents.some(
          (e) =>
            e.type === "peer_message_updated" &&
            e.target_seq === queuedCard?.seq &&
            e.status === "received",
        ),
      );
      const finalSenderEvents = manager.pollEvents(sender.worker_id, 0, "conv-start-queue").events;
      const sentCard = finalSenderEvents.find(
        (e) => e.type === "peer_message" && e.text === "peer-while-starting",
      );
      assert.equal(sentCard?.status, "delivered");
      assert.ok(
        finalSenderEvents.some(
          (e) =>
            e.type === "peer_message_updated" &&
            e.target_seq === sentCard?.seq &&
            e.status === "delivered",
        ),
      );
    } finally {
      await manager.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("drops a queued peer message from a less permissive sender once starting worker mode applies", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-start-drop-"));
    const logPath = path.join(tmpDir, "acp.log");
    const gatePath = path.join(tmpDir, "gate");
    const releasePath = path.join(tmpDir, "release");
    const manager = createManager({
      acpArgs: ["-e", GATED_MODE_ACP_SCRIPT, logPath, gatePath, releasePath],
    });
    try {
      const sender = await manager.spawnWorker({
        conversation_id: "conv-start-drop",
        name: "restricted",
        mode: "plan",
        prompt: "sender-ready",
      });
      await waitForStatus(manager, sender.worker_id, "idle");

      const spawnPromise = manager.spawnWorker({
        conversation_id: "conv-start-drop",
        name: "elevated",
        mode: "auto",
        prompt: "initial-task",
      });
      await waitForFile(gatePath);

      const peerRes = await manager.handlePostMessage(
        sender.worker_id,
        "elevated",
        "must-be-dropped",
      );
      assert.equal(peerRes.ok, true);
      assert.equal(peerRes.delivered, "queued");

      fs.writeFileSync(releasePath, "go");
      const target = await spawnPromise;
      await waitForStatus(manager, target.worker_id, "idle");
      await delay(50);

      const targetSessionId = fs.readFileSync(gatePath, "utf8").trim();
      const targetPrompts = readEntries(logPath).filter(
        (e) => e.sessionId === targetSessionId && e.method === "session/prompt",
      );
      assert.equal(targetPrompts.length, 1);
      assert.equal(targetPrompts[0]?.text, "initial-task");

      const events = manager.pollEvents(target.worker_id, 0, "conv-start-drop").events;
      assert.ok(
        events.some((e) => e.type === "warning" && (e.text ?? "").includes("Dropped a queued")),
        "expected warning event for dropped queued message",
      );
      const targetMsg = events.find(
        (e) => e.type === "peer_message" && e.text === "must-be-dropped",
      );
      assert.equal(targetMsg?.status, "blocked");
      assert.ok(
        events.some(
          (e) =>
            e.type === "peer_message_updated" &&
            e.target_seq === targetMsg?.seq &&
            e.status === "blocked",
        ),
      );
      assert.equal(
        events.some((e) => e.type === "peer_message" && e.status === "queued"),
        false,
      );
      const senderEvents = manager.pollEvents(sender.worker_id, 0, "conv-start-drop").events;
      const senderMsg = senderEvents.find(
        (e) => e.type === "peer_message" && e.text === "must-be-dropped",
      );
      assert.equal(senderMsg?.status, "blocked");
      assert.ok(
        senderEvents.some(
          (e) =>
            e.type === "peer_message_updated" &&
            e.target_seq === senderMsg?.seq &&
            e.status === "blocked",
        ),
      );
    } finally {
      await manager.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("never dispatches queued peer messages when mode fails to apply during spawn", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-start-fail-"));
    const logPath = path.join(tmpDir, "acp.log");
    const gatePath = path.join(tmpDir, "gate");
    const releasePath = path.join(tmpDir, "release");
    const manager = createManager({
      acpArgs: ["-e", GATED_MODE_ACP_SCRIPT, logPath, gatePath, releasePath, "fail"],
    });
    try {
      const sender = await manager.spawnWorker({
        conversation_id: "conv-start-fail",
        name: "sender",
        mode: "auto",
        prompt: "sender-ready",
      });
      await waitForStatus(manager, sender.worker_id, "idle");

      const spawnPromise = manager.spawnWorker({
        conversation_id: "conv-start-fail",
        name: "doomed",
        mode: "accept-edits",
        prompt: "initial-task",
      });
      await waitForFile(gatePath);

      const peerRes = await manager.handlePostMessage(sender.worker_id, "doomed", "never-deliver");
      assert.equal(peerRes.ok, true);
      assert.equal(peerRes.delivered, "queued");

      fs.writeFileSync(releasePath, "go");
      await assert.rejects(
        () => spawnPromise,
        (err: unknown) => err instanceof WorkerError && err.code === "MODE_SET_FAILED",
      );
      await delay(50);

      const doomedSessionId = fs.readFileSync(gatePath, "utf8").trim();
      const doomedPrompts = readEntries(logPath).filter(
        (e) => e.sessionId === doomedSessionId && e.method === "session/prompt",
      );
      assert.equal(doomedPrompts.length, 0);
      assert.equal(
        manager.listWorkers("conv-start-fail", { strict: true }).some((w) => w.name === "doomed"),
        false,
      );
    } finally {
      await manager.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reports WORKER_STARTING instead of MODE_ESCALATION_DENIED on telra_bus follow_up_worker", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-start-bus-"));
    const logPath = path.join(tmpDir, "acp.log");
    const gatePath = path.join(tmpDir, "gate");
    const releasePath = path.join(tmpDir, "release");
    const manager = createManager({
      acpArgs: ["-e", GATED_MODE_ACP_SCRIPT, logPath, gatePath, releasePath],
    });
    try {
      const parent = await manager.spawnWorker({
        conversation_id: "conv-start-bus",
        name: "parent",
        mode: "auto",
        prompt: "parent-ready",
      });
      await waitForStatus(manager, parent.worker_id, "idle");

      const spawnPromise = manager.spawnWorker({
        conversation_id: "conv-start-bus",
        parent_worker_id: parent.worker_id,
        name: "child",
        mode: "auto",
        prompt: "child-task",
      });
      await waitForFile(gatePath);

      const child = manager
        .listWorkers("conv-start-bus", { strict: true })
        .find((w) => w.name === "child");
      assert.ok(child);
      assert.equal(child.status, "starting");

      await manager.followUpWorker(
        parent.worker_id,
        `[BUS_CALL:follow_up_worker:${JSON.stringify({ worker_id: child.worker_id, prompt: "too-early" })}]`,
        false,
        "conv-start-bus",
      );
      await waitForStatus(manager, parent.worker_id, "idle");
      const reply = manager.getWorkerResult(parent.worker_id, undefined, "conv-start-bus");
      assert.match(reply.final_message, /WORKER_STARTING/);
      assert.doesNotMatch(reply.final_message, /MODE_ESCALATION_DENIED/);

      fs.writeFileSync(releasePath, "go");
      const spawnedChild = await spawnPromise;
      await waitForStatus(manager, spawnedChild.worker_id, "idle");
    } finally {
      await manager.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
