import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { startDaemon } from "../src/daemon.ts";
import { buildHookOutput } from "../src/hook.ts";
import {
  daemonHttpRequest,
  ensureDaemonRunning,
  readRuntimeInfo,
  writeRuntimeInfo,
} from "../src/runtime.ts";
import { WorkerError } from "../src/types.ts";
import { extractMentionTokens, WorkerManager } from "../src/worker-manager.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_ACP = path.join(__dirname, "mock-acp-server.ts");
const WORKER_CTL = path.resolve(__dirname, "..", "bin", "worker-ctl");
const MCP_BIN = path.resolve(__dirname, "..", "bin", "tether-mcp");

function createManager(overrides: Partial<ConstructorParameters<typeof WorkerManager>[0]> = {}) {
  return new WorkerManager({
    acpCommand: process.execPath,
    acpArgs: [MOCK_ACP],
    sandbox: false,
    enableLoopbackMcp: true,
    cancelSettleTimeoutMs: 2_000,
    ...overrides,
  });
}

function waitForStatus(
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

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("tether state machine", () => {
  it("applies config strictly in model -> thought_level -> mode order and warns on unsupported effort", async () => {
    const manager = createManager();
    try {
      const spawned = await manager.spawnWorker({
        name: "cfg-test",
        prompt: "[REPORT_CONFIG_ORDER]",
        model: "gemini-2.5-pro",
        thought_level: "high",
        mode: "accept-edits",
      });
      await waitForStatus(manager, spawned.worker_id, "idle");
      const result = manager.getWorkerResult(spawned.worker_id);
      assert.equal(
        result.final_message,
        "ORDER:model=gemini-2.5-pro,thought_level=high,mode=accept-edits",
      );
      assert.equal(spawned.warnings.length, 0);

      // Unsupported thought_level should warn without crashing
      const updated = await manager.setWorkerConfig(spawned.worker_id, {
        mode: "plan",
        thought_level: "unsupported-effort",
        model: "claude-sonnet",
      });
      assert.equal(updated.warnings.length, 1);
      assert.match(updated.warnings[0] ?? "", /Unsupported thought_level/);
      assert.equal(updated.worker.model, "claude-sonnet");
      assert.equal(updated.worker.mode, "plan");
    } finally {
      await manager.shutdown();
    }
  });

  it("keeps inFlightPrompts > 0 when P1 resolves early on concurrent P2 steer and flips user_steer pending -> applied", async () => {
    const manager = createManager();
    try {
      const spawned = await manager.spawnWorker({
        name: "steer-test",
        prompt: "[SLOW_STEER_P1]",
      });
      await delay(60);

      const steerAck = await manager.steerWorker(spawned.worker_id, "[STEER_P2]");
      assert.equal(steerAck.in_flight_prompts, 2);
      assert.equal(steerAck.status, "steering");

      // Immediately after steer ACK, marker must be pending
      const pollImmediate = manager.pollEvents(spawned.worker_id, 0);
      const steerEv = pollImmediate.events.find((e) => e.seq === steerAck.seq);
      assert.ok(steerEv);
      assert.equal(steerEv.type, "user_steer");
      assert.equal(steerEv.status, "pending");

      // Wait ~90ms: P1 already resolved early with end_turn, trailing P1 chunk arrived,
      // worker MUST NOT be idle yet because P2 is still running!
      await delay(90);
      const mid = manager.listWorkers().find((w) => w.worker_id === spawned.worker_id);
      assert.ok(mid, "expected spawned worker in listWorkers");
      assert.equal(mid.in_flight_prompts, 1);
      assert.equal(mid.status, "running");

      // And trailing chunk should have flipped the steer marker to applied
      const pollMid = manager.pollEvents(spawned.worker_id, 0);
      const steerEvMid = pollMid.events.find((e) => e.seq === steerAck.seq);
      assert.equal(steerEvMid?.status, "applied");
      assert.ok(
        pollMid.events.some(
          (e) => e.type === "user_steer_applied" && e.target_seq === steerAck.seq,
        ),
      );

      // Now wait for P2 to finish
      await waitForStatus(manager, spawned.worker_id, "idle");
      const finalRes = manager.getWorkerResult(spawned.worker_id);
      assert.match(finalRes.final_message, /P2-applied-done/);
    } finally {
      await manager.shutdown();
    }
  });

  it("guards against -32603 with PERMISSION_PENDING and supports denyPendingAndSteer", async () => {
    const manager = createManager();
    try {
      const spawned = await manager.spawnWorker({
        name: "perm-test",
        prompt: "[ASK_PERMISSION]",
      });
      await waitForStatus(manager, spawned.worker_id, "needs_permission");

      // Plain steer must reject with PERMISSION_PENDING
      await assert.rejects(
        () => manager.steerWorker(spawned.worker_id, "redirect"),
        (err: unknown) => {
          assert.ok(err instanceof WorkerError);
          assert.equal(err.code, "PERMISSION_PENDING");
          return true;
        },
      );

      // denyPendingAndSteer resolves open permission as denied and dispatches P2 without -32603
      const ack = await manager.steerWorker(spawned.worker_id, "redirect-now", {
        denyPendingAndSteer: true,
      });
      assert.equal(ack.denied_permission_ids.length, 1);

      await waitForStatus(manager, spawned.worker_id, "idle");
      const res = manager.getWorkerResult(spawned.worker_id);
      assert.equal(res.error, undefined);
      assert.match(res.final_message, /echo:redirect-now/);
    } finally {
      await manager.shutdown();
    }
  });

  it("interrupt_worker sends session/cancel, awaits settlement, then dispatches replacement prompt", async () => {
    const manager = createManager();
    try {
      const spawned = await manager.spawnWorker({
        name: "int-test",
        prompt: "[SLOW_TASK]",
      });
      await delay(80);

      const intAck = await manager.interruptWorker(spawned.worker_id, "replacement-task");
      assert.equal(intAck.cancelled, true);

      await waitForStatus(manager, spawned.worker_id, "idle");
      const res = manager.getWorkerResult(spawned.worker_id);
      assert.match(res.final_message, /\[cancelled\]/);
      assert.match(res.final_message, /echo:replacement-task/);
    } finally {
      await manager.shutdown();
    }
  });

  it("isolates workers, active selection, events, results, and messaging per conversation", async () => {
    const manager = createManager();
    try {
      const wA1 = await manager.spawnWorker({
        conversation_id: "conv-a",
        name: "alpha-1",
        prompt: "task-a1",
      });
      const wA2 = await manager.spawnWorker({
        conversation_id: "conv-a",
        name: "alpha-2",
        prompt: "task-a2",
      });
      const wB1 = await manager.spawnWorker({
        conversation_id: "conv-b",
        name: "beta-1",
        prompt: "task-b1",
      });

      await Promise.all([
        waitForStatus(manager, wA1.worker_id, "idle"),
        waitForStatus(manager, wA2.worker_id, "idle"),
        waitForStatus(manager, wB1.worker_id, "idle"),
      ]);

      // Strict per-conversation listing
      const listA = manager.listWorkers("conv-a");
      const listB = manager.listWorkers("conv-b");
      const listC = manager.listWorkers("conv-c");
      const listUnscopedStrict = manager.listWorkers("", { strict: true });

      assert.deepEqual(listA.map((w) => w.worker_id).sort(), [wA1.worker_id, wA2.worker_id].sort());
      assert.deepEqual(
        listB.map((w) => w.worker_id),
        [wB1.worker_id],
      );
      assert.deepEqual(listC, []);
      assert.deepEqual(listUnscopedStrict, []);

      // Independent active worker tracking + no cross-conversation leak via pollEvents
      const pollA = manager.pollEvents(wA1.worker_id, 0, "conv-a");
      assert.equal(pollA.conversation_id, "conv-a");
      assert.equal(pollA.active_worker_id, wA1.worker_id);
      assert.equal(pollA.workers.length, 2);

      // Polling conv-b while passing a conv-a worker_id and non-zero sinceSeq must NOT expose
      // conv-a's worker and must return conv-b's fallback worker events from seq 0
      const pollB = manager.pollEvents(wA1.worker_id, 999, "conv-b");
      assert.equal(pollB.conversation_id, "conv-b");
      assert.equal(pollB.active_worker_id, wB1.worker_id);
      assert.equal(pollB.workers.length, 1);
      assert.ok(pollB.events.length > 0);

      // Polling conv-c (new conversation with no workers) returns empty
      const pollC = manager.pollEvents(undefined, 0, "conv-c");
      assert.equal(pollC.conversation_id, "conv-c");
      assert.equal(pollC.active_worker_id, null);
      assert.deepEqual(pollC.workers, []);
      assert.deepEqual(pollC.events, []);

      // Polling unscoped ("") does not leak conv-a or conv-b workers
      const pollUnscoped = manager.pollEvents(undefined, 0, "");
      assert.equal(pollUnscoped.active_worker_id, null);
      assert.deepEqual(pollUnscoped.workers, []);

      // Cross-conversation access guards (both mismatched ID and empty unscoped "")
      assert.throws(
        () => manager.getWorkerResult(wA1.worker_id, undefined, "conv-b"),
        (err: unknown) => err instanceof WorkerError && err.code === "WORKER_NOT_FOUND",
      );
      assert.throws(
        () => manager.getWorkerResult(wA1.worker_id, undefined, ""),
        (err: unknown) => err instanceof WorkerError && err.code === "WORKER_NOT_FOUND",
      );
      await assert.rejects(
        () => manager.followUpWorker(wA1.worker_id, "hijack", false, "conv-b"),
        (err: unknown) => err instanceof WorkerError && err.code === "WORKER_NOT_FOUND",
      );
      await assert.rejects(
        () => manager.followUpWorker(wA1.worker_id, "hijack-unscoped", false, ""),
        (err: unknown) => err instanceof WorkerError && err.code === "WORKER_NOT_FOUND",
      );
      await assert.rejects(
        () => manager.closeWorker(wA1.worker_id, "conv-b"),
        (err: unknown) => err instanceof WorkerError && err.code === "WORKER_NOT_FOUND",
      );
      await assert.rejects(
        () => manager.closeWorker(wA1.worker_id, ""),
        (err: unknown) => err instanceof WorkerError && err.code === "WORKER_NOT_FOUND",
      );

      // Peer messaging across conversations is blocked; main inbox is scoped
      const crossPeer = await manager.handlePostMessage(wA1.worker_id, wB1.worker_id, "cross");
      assert.equal(crossPeer.ok, false);
      assert.equal(crossPeer.delivered, "recipient_not_found");

      const mainMsg = await manager.handlePostMessage(wA1.worker_id, "main", "only-for-a");
      assert.equal(mainMsg.ok, true);
      assert.equal(manager.pollEvents(undefined, 0, "conv-a").main_messages.length, 1);
      assert.equal(manager.pollEvents(undefined, 0, "conv-b").main_messages.length, 0);
    } finally {
      await manager.shutdown();
    }
  });

  it("surfaces available_conversations on unscoped polls while keeping scoped polls isolated and excluding closed workers", async () => {
    const manager = createManager();
    try {
      const wA1 = await manager.spawnWorker({
        conversation_id: "conv-alpha",
        name: "auditor",
        prompt: "task-a1",
      });
      const wA2 = await manager.spawnWorker({
        conversation_id: "conv-alpha",
        name: "tester",
        prompt: "task-a2",
      });
      const wB1 = await manager.spawnWorker({
        conversation_id: "conv-beta",
        name: "perm-worker",
        prompt: "[ASK_PERMISSION]",
      });

      await Promise.all([
        waitForStatus(manager, wA1.worker_id, "idle"),
        waitForStatus(manager, wA2.worker_id, "idle"),
        waitForStatus(manager, wB1.worker_id, "needs_permission"),
      ]);

      // Unscoped poll keeps workers/events empty but includes available_conversations
      const unscoped = manager.pollEvents(undefined, 0, "");
      assert.equal(unscoped.conversation_id, null);
      assert.deepEqual(unscoped.workers, []);
      assert.equal(unscoped.active_worker_id, null);
      assert.ok(Array.isArray(unscoped.available_conversations));
      assert.equal(unscoped.available_conversations.length, 2);

      const byConv = new Map(unscoped.available_conversations.map((c) => [c.conversation_id, c]));
      const alpha = byConv.get("conv-alpha");
      const beta = byConv.get("conv-beta");
      assert.ok(alpha);
      assert.equal(alpha.worker_count, 2);
      assert.equal(alpha.active_count, 0);
      assert.equal(alpha.pending_permissions, 0);
      assert.deepEqual([...alpha.worker_names].sort(), ["auditor", "tester"]);

      assert.ok(beta);
      assert.equal(beta.worker_count, 1);
      assert.equal(beta.active_count, 1);
      assert.equal(beta.pending_permissions, 1);
      assert.deepEqual(beta.worker_names, ["perm-worker"]);

      // Scoped polls (both populated and empty) never expose available_conversations
      assert.equal(
        manager.pollEvents(undefined, 0, "conv-alpha").available_conversations,
        undefined,
      );
      assert.equal(
        manager.pollEvents(undefined, 0, "conv-empty").available_conversations,
        undefined,
      );

      // Closing all workers in conv-beta removes it from available_conversations
      await manager.closeWorker(wB1.worker_id, "conv-beta");
      await delay(20);
      const afterClose = manager.pollEvents(undefined, 0, "");
      assert.equal(afterClose.available_conversations?.length, 1);
      assert.equal(afterClose.available_conversations?.[0]?.conversation_id, "conv-alpha");
    } finally {
      await manager.shutdown();
    }
  });

  it("rejects followUpWorker with WORKER_CLOSED when worker is closed and idle", async () => {
    const manager = createManager();
    try {
      const spawned = await manager.spawnWorker({
        name: "close-followup-test",
        prompt: "initial-task",
      });
      await waitForStatus(manager, spawned.worker_id, "idle");
      await manager.closeWorker(spawned.worker_id);

      const beforePoll = manager.pollEvents(spawned.worker_id, 0);
      const seqBefore = beforePoll.next_seq;
      const summaryBefore = manager.listWorkers().find((w) => w.worker_id === spawned.worker_id);
      assert.equal(summaryBefore?.status, "closed");
      assert.equal(summaryBefore?.in_flight_prompts, 0);

      await assert.rejects(
        () => manager.followUpWorker(spawned.worker_id, "after-close", false),
        (err: unknown) =>
          err instanceof WorkerError && err.code === "WORKER_CLOSED" && err.statusCode === 409,
      );

      const afterPoll = manager.pollEvents(spawned.worker_id, seqBefore);
      assert.equal(afterPoll.events.length, 0);
      assert.equal(
        manager.listWorkers().find((w) => w.worker_id === spawned.worker_id)?.status,
        "closed",
      );
    } finally {
      await manager.shutdown();
    }
  });

  it("rejects setWorkerConfig with WORKER_CLOSED when worker is closed", async () => {
    const manager = createManager();
    try {
      const spawned = await manager.spawnWorker({
        name: "close-config-test",
        prompt: "initial-task",
      });
      await waitForStatus(manager, spawned.worker_id, "idle");
      await manager.closeWorker(spawned.worker_id);

      const beforePoll = manager.pollEvents(spawned.worker_id, 0);
      const seqBefore = beforePoll.next_seq;
      const summaryBefore = manager.listWorkers().find((w) => w.worker_id === spawned.worker_id);
      assert.equal(summaryBefore?.status, "closed");

      await assert.rejects(
        () => manager.setWorkerConfig(spawned.worker_id, { model: "claude-sonnet", mode: "plan" }),
        (err: unknown) =>
          err instanceof WorkerError && err.code === "WORKER_CLOSED" && err.statusCode === 409,
      );

      const afterPoll = manager.pollEvents(spawned.worker_id, seqBefore);
      assert.equal(afterPoll.events.length, 0);
      assert.equal(
        manager.listWorkers().find((w) => w.worker_id === spawned.worker_id)?.status,
        "closed",
      );
    } finally {
      await manager.shutdown();
    }
  });

  it("rejects interruptWorker with WORKER_CLOSED when worker closes while awaiting cancel settlement", async () => {
    const manager = createManager();
    try {
      const spawned = await manager.spawnWorker({
        name: "close-during-interrupt",
        prompt: "[SLOW_TASK]",
      });
      await delay(60);

      const interruptPromise = manager.interruptWorker(spawned.worker_id, "should-not-dispatch");
      const closePromise = manager.closeWorker(spawned.worker_id);

      await Promise.all([
        closePromise,
        assert.rejects(
          () => interruptPromise,
          (err: unknown) =>
            err instanceof WorkerError && err.code === "WORKER_CLOSED" && err.statusCode === 409,
        ),
      ]);

      const summary = manager.listWorkers().find((w) => w.worker_id === spawned.worker_id);
      assert.equal(summary?.status, "closed");
      assert.equal(summary?.in_flight_prompts, 0);
      const events = manager.pollEvents(spawned.worker_id, 0).events;
      assert.equal(
        events.some((e) => e.type === "user_prompt" && e.text === "should-not-dispatch"),
        false,
      );
    } finally {
      await manager.shutdown();
    }
  });

  it("rejects steerWorker with WORKER_CLOSED when worker closes while flushing denied permissions", async () => {
    const manager = createManager();
    try {
      const spawned = await manager.spawnWorker({
        name: "close-during-steer",
        prompt: "[ASK_PERMISSION]",
      });
      await waitForStatus(manager, spawned.worker_id, "needs_permission");

      const steerPromise = manager.steerWorker(spawned.worker_id, "should-not-dispatch", {
        denyPendingAndSteer: true,
      });
      const closePromise = manager.closeWorker(spawned.worker_id);

      await Promise.all([
        closePromise,
        assert.rejects(
          () => steerPromise,
          (err: unknown) =>
            err instanceof WorkerError && err.code === "WORKER_CLOSED" && err.statusCode === 409,
        ),
      ]);

      const summary = manager.listWorkers().find((w) => w.worker_id === spawned.worker_id);
      assert.equal(summary?.status, "closed");
      assert.equal(summary?.in_flight_prompts, 0);
      const events = manager.pollEvents(spawned.worker_id, 0).events;
      assert.equal(
        events.some((e) => e.type === "user_steer"),
        false,
      );
    } finally {
      await manager.shutdown();
    }
  });
});

describe("PreToolUse conversation_id hook", () => {
  it("injects conversation_id for tether_workers calls and ignores other servers", () => {
    const injected = buildHookOutput({
      conversationId: "conv-123",
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "tether_workers",
          ToolName: "spawn_worker",
          Arguments: { name: "auditor", prompt: "audit repo" },
        },
      },
    });
    assert.deepEqual(injected, {
      decision: "allow",
      overwrite: {
        Arguments: {
          name: "auditor",
          prompt: "audit repo",
          conversation_id: "conv-123",
        },
      },
    });

    // No-op when already matching
    const alreadySet = buildHookOutput({
      conversationId: "conv-123",
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "tether_workers",
          ToolName: "list_workers",
          Arguments: { conversation_id: "conv-123" },
        },
      },
    });
    assert.deepEqual(alreadySet, {});

    // Ignores unrelated MCP servers
    const otherServer = buildHookOutput({
      conversationId: "conv-123",
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "other_server",
          ToolName: "spawn_worker",
          Arguments: {},
        },
      },
    });
    assert.deepEqual(otherServer, {});

    // Supports direct MCP tool calls
    const direct = buildHookOutput({
      conversationId: "conv-456",
      toolCall: {
        name: "mcp_tether_workers_open_workers_pane",
        args: {},
      },
    });
    assert.deepEqual(direct, {
      decision: "allow",
      overwrite: {
        conversation_id: "conv-456",
      },
    });
  });
});

describe("daemon + worker-ctl wait", () => {
  it("exits on worker idle and on post_message('main', ...)", async () => {
    const runtimeDir = fs.mkdtempSync("/tmp/agy-w-");
    const daemon = await startDaemon({
      runtimeDir,
      transport: "unix",
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      enableLoopbackMcp: true,
    });

    try {
      // 1) Exit on idle
      const w1 = await daemon.manager.spawnWorker({ name: "w1", prompt: "quick-job" });
      const waitIdleOut = await runCtl(runtimeDir, [
        "wait",
        "--any",
        "--ids",
        w1.worker_id,
        "--timeout",
        "5",
      ]);
      assert.equal(waitIdleOut.code, 0, `worker-ctl failed: ${waitIdleOut.stderr}`);
      const waitIdleJson = JSON.parse(waitIdleOut.stdout);
      assert.equal(waitIdleJson.reason, "worker_idle");
      assert.equal(waitIdleJson.worker.worker_id, w1.worker_id);

      // 2) Exit on post_message("main", ...) BEFORE worker reaches idle
      const w2 = await daemon.manager.spawnWorker({ name: "w2", prompt: "[POST_MAIN]" });
      const waitMsgOut = await runCtl(runtimeDir, [
        "wait",
        "--any",
        "--ids",
        w2.worker_id,
        "--timeout",
        "5",
      ]);
      assert.equal(waitMsgOut.code, 0, `worker-ctl failed: ${waitMsgOut.stderr}`);
      const waitMsgJson = JSON.parse(waitMsgOut.stdout);
      assert.equal(waitMsgJson.reason, "main_message");
      assert.equal(waitMsgJson.message.sender, w2.worker_id);
      assert.equal(waitMsgJson.message.body, "hello from worker");

      // 3) Conversation-scoped worker-ctl list only sees workers from that conversation
      const wConvA = await daemon.manager.spawnWorker({
        conversation_id: "conv-ctl-a",
        name: "ctl-a",
        prompt: "quick-a",
      });
      const wConvB = await daemon.manager.spawnWorker({
        conversation_id: "conv-ctl-b",
        name: "ctl-b",
        prompt: "quick-b",
      });
      const listA = await runCtl(runtimeDir, ["list"], {
        ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-a",
      });
      assert.equal(listA.code, 0, `worker-ctl list failed: ${listA.stderr}`);
      const listAJson = JSON.parse(listA.stdout);
      assert.deepEqual(
        listAJson.workers.map((w: { worker_id: string }) => w.worker_id),
        [wConvA.worker_id],
      );

      const waitB = await runCtl(runtimeDir, ["wait", "--any", "--timeout", "5"], {
        ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-b",
      });
      assert.equal(waitB.code, 0, `worker-ctl wait conv-b failed: ${waitB.stderr}`);
      const waitBJson = JSON.parse(waitB.stdout);
      assert.equal(waitBJson.worker.worker_id, wConvB.worker_id);

      // 4) Daemon HTTP GET /result preserves explicit empty conversation_id= and rejects scoped worker
      const emptyResultRes = await daemonHttpRequest<{ error?: { code?: string } }>(
        daemon.info,
        "GET",
        `/result?worker_id=${encodeURIComponent(wConvA.worker_id)}&conversation_id=`,
      );
      assert.equal(emptyResultRes.status, 404);
      assert.equal(emptyResultRes.data.error?.code, "WORKER_NOT_FOUND");

      const matchingResultRes = await daemonHttpRequest<{
        worker_id?: string;
        conversation_id?: string;
      }>(
        daemon.info,
        "GET",
        `/result?worker_id=${encodeURIComponent(wConvA.worker_id)}&conversation_id=conv-ctl-a`,
      );
      assert.equal(matchingResultRes.status, 200);
      assert.equal(matchingResultRes.data.worker_id, wConvA.worker_id);
      assert.equal(matchingResultRes.data.conversation_id, "conv-ctl-a");

      // 5) MCP server prioritizes host _meta over caller args and forwards empty conversation_id
      const mcpResponses = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2024-11-05" },
          },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "list_workers",
              arguments: { conversation_id: "conv-ctl-b" },
              _meta: { conversationId: "conv-ctl-a" },
            },
          },
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "get_worker_result",
              arguments: { worker_id: wConvA.worker_id },
            },
          },
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "close_worker",
              arguments: { worker_id: wConvA.worker_id },
            },
          },
        ],
        { TETHER_RUNTIME_DIR: runtimeDir },
      );

      const metaListRes = mcpResponses.find((r) => r.id === 2)?.result as
        | {
            structuredContent?: { conversation_id?: string; workers: Array<{ worker_id: string }> };
          }
        | undefined;
      assert.equal(metaListRes?.structuredContent?.conversation_id, "conv-ctl-a");
      assert.deepEqual(
        metaListRes?.structuredContent?.workers.map((w) => w.worker_id),
        [wConvA.worker_id],
      );

      const unscopedResult = mcpResponses.find((r) => r.id === 3)?.result as
        | { isError?: boolean; structuredContent?: { error?: { code?: string } } }
        | undefined;
      assert.equal(unscopedResult?.isError, true);
      assert.equal(unscopedResult?.structuredContent?.error?.code, "WORKER_NOT_FOUND");

      const unscopedClose = mcpResponses.find((r) => r.id === 4)?.result as
        | { isError?: boolean; structuredContent?: { error?: { code?: string } } }
        | undefined;
      assert.equal(unscopedClose?.isError, true);
      assert.equal(unscopedClose?.structuredContent?.error?.code, "WORKER_NOT_FOUND");
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

describe("MCP server metadata & visibility split", () => {
  it("exposes aux_pane entrypoints without global and splits app-only tools", async () => {
    const responses = await runMcpSession([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 4, method: "resources/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "resources/read",
        params: { uri: "ui://tether/sidebar.html" },
      },
    ]);

    interface McpToolEntry {
      name: string;
      _meta?: {
        ui?: {
          resourceUri?: string;
          visibility?: string[];
        };
        "com.google.antigravity/ui"?: {
          entrypoints?: Array<{
            type?: string;
            title?: string;
            tabKey?: string;
          }>;
        };
      };
    }

    const toolsResult = responses.find((r) => r.id === 2)?.result as
      | { tools?: McpToolEntry[] }
      | undefined;
    const toolsList = toolsResult?.tools ?? [];
    const byName = new Map(toolsList.map((t) => [t.name, t]));

    for (const modelTool of [
      "spawn_worker",
      "follow_up_worker",
      "list_workers",
      "get_worker_result",
      "open_workers_pane",
    ]) {
      const tool = byName.get(modelTool);
      assert.ok(tool, `missing model tool ${modelTool}`);
      const vis = tool._meta?.ui?.visibility;
      assert.notDeepEqual(vis, ["app"]);
    }

    for (const appTool of [
      "poll_events",
      "steer_worker",
      "interrupt_worker",
      "resolve_permission",
      "set_worker_config",
      "close_worker",
    ]) {
      const tool = byName.get(appTool);
      assert.ok(tool, `missing app-only tool ${appTool}`);
      assert.deepEqual(tool._meta?.ui?.visibility, ["app"]);
    }

    for (const paneTool of ["spawn_worker", "open_workers_pane"]) {
      const meta = byName.get(paneTool)?._meta;
      assert.equal(meta?.ui?.resourceUri, "ui://tether/sidebar.html");
      const entrypoints = meta?.["com.google.antigravity/ui"]?.entrypoints ?? [];
      assert.equal(entrypoints.length, 1);
      assert.equal(entrypoints[0]?.type, "aux_pane");
      assert.equal(entrypoints[0]?.title, "Tether");
      assert.equal(entrypoints[0]?.tabKey, "resourceUri");
    }

    const listResult = responses.find((r) => r.id === 4)?.result as
      | {
          resources?: Array<{
            uri?: string;
            _meta?: { ui?: { csp?: { resourceDomains?: string[] } } };
          }>;
        }
      | undefined;
    const listedSidebar = listResult?.resources?.find((r) => r.uri === "ui://tether/sidebar.html");
    assert.deepEqual(listedSidebar?._meta?.ui?.csp?.resourceDomains, [
      "https://fonts.googleapis.com",
      "https://fonts.gstatic.com",
    ]);

    const readResult = responses.find((r) => r.id === 3)?.result as
      | {
          contents?: Array<{
            mimeType?: string;
            text?: string;
            _meta?: { ui?: { csp?: { resourceDomains?: string[] } } };
          }>;
        }
      | undefined;
    const resRead = readResult?.contents?.[0];
    assert.equal(resRead?.mimeType, "text/html;profile=mcp-app");
    assert.ok(resRead?.text?.includes("poll_events"));
    assert.deepEqual(resRead?._meta?.ui?.csp?.resourceDomains, [
      "https://fonts.googleapis.com",
      "https://fonts.gstatic.com",
    ]);
  });

  it("refuses to overwrite runtime.json when an existing daemon PID is alive but unreachable", async () => {
    const runtimeDir = fs.mkdtempSync("/tmp/tether-live-guard-");
    try {
      const sentinel = {
        transport: "unix" as const,
        socketPath: path.join(runtimeDir, "missing.sock"),
        token: "sentinel-token",
        pid: process.pid,
        startedAt: new Date().toISOString(),
        processPerSession: false,
      };
      writeRuntimeInfo(sentinel, runtimeDir);

      await assert.rejects(
        () => ensureDaemonRunning({ runtimeDir, startupTimeoutMs: 1_000 }),
        /Refusing to overwrite live daemon state/,
      );

      const after = readRuntimeInfo(runtimeDir);
      assert.deepEqual(after, sentinel);

      // worker-ctl stop-daemon must exit non-zero with error JSON when daemon socket is unreachable
      const stopRes = await runCtl(runtimeDir, ["stop-daemon"]);
      assert.notEqual(stopRes.code, 0);
      const stopErr = JSON.parse(stopRes.stderr);
      assert.equal(stopErr.ok, false);
      assert.equal(stopErr.stopped, false);
      assert.ok(typeof stopErr.error === "string" && stopErr.error.length > 0);
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

describe("tether_bus name resolution and @mention auto-handoff", () => {
  it("extracts mention tokens while ignoring code blocks, inline code, emails, and scoped packages", () => {
    const text = [
      "Hey @reviewer please check (@tester) and >@main.",
      "Duplicate @Reviewer should be deduped.",
      "Email foo@bar.com and package @scope/pkg must be ignored.",
      "Inline `@inline_ignored` must be ignored.",
      "```ts",
      "// @fenced_ignored",
      "const x = '@also_ignored';",
      "```",
    ].join("\n");

    assert.deepEqual(extractMentionTokens(text), ["reviewer", "tester", "main"]);
  });

  it("resolves post_message recipients by id, exact name, case-insensitive name, and @name with ambiguous/closed guards", async () => {
    const manager = createManager();
    try {
      const impl = await manager.spawnWorker({
        conversation_id: "conv-bus",
        name: "implementer",
        prompt: "ready",
      });
      const rev = await manager.spawnWorker({
        conversation_id: "conv-bus",
        name: "Reviewer",
        prompt: "ready",
      });
      const helperA = await manager.spawnWorker({
        conversation_id: "conv-bus",
        name: "helper",
        prompt: "ready",
      });
      const helperB = await manager.spawnWorker({
        conversation_id: "conv-bus",
        name: "helper",
        prompt: "ready",
      });
      const closedWorker = await manager.spawnWorker({
        conversation_id: "conv-bus",
        name: "archived",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(manager, impl.worker_id, "idle"),
        waitForStatus(manager, rev.worker_id, "idle"),
        waitForStatus(manager, helperA.worker_id, "idle"),
        waitForStatus(manager, helperB.worker_id, "idle"),
        waitForStatus(manager, closedWorker.worker_id, "idle"),
      ]);

      await manager.closeWorker(closedWorker.worker_id, "conv-bus");

      // Exact name
      const byExact = await manager.handlePostMessage(impl.worker_id, "Reviewer", "msg-exact");
      assert.equal(byExact.ok, true);
      assert.equal(byExact.delivered, "immediate");
      assert.equal(byExact.resolved_worker_id, rev.worker_id);
      assert.equal(byExact.resolved_name, "Reviewer");
      await waitForStatus(manager, rev.worker_id, "idle");

      // Case-insensitive + leading @
      const byAtCi = await manager.handlePostMessage(impl.worker_id, "@reviewer", "msg-at-ci");
      assert.equal(byAtCi.ok, true);
      assert.equal(byAtCi.delivered, "immediate");
      assert.equal(byAtCi.resolved_worker_id, rev.worker_id);
      await waitForStatus(manager, rev.worker_id, "idle");

      // Queued while busy
      await manager.followUpWorker(rev.worker_id, "[SLOW_TASK]", false, "conv-bus");
      await delay(50);
      const queued = await manager.handlePostMessage(impl.worker_id, "reviewer", "msg-queued");
      assert.equal(queued.ok, true);
      assert.equal(queued.delivered, "queued");
      assert.equal(queued.resolved_worker_id, rev.worker_id);

      // Ambiguous duplicate names
      const ambig = await manager.handlePostMessage(impl.worker_id, "helper", "which-one");
      assert.equal(ambig.ok, false);
      assert.equal(ambig.delivered, "ambiguous_recipient");
      assert.equal(ambig.candidates?.length, 2);
      assert.deepEqual(
        ambig.candidates?.map((c) => c.worker_id).sort(),
        [helperA.worker_id, helperB.worker_id].sort(),
      );

      // Closed target by name and by id
      const closedByName = await manager.handlePostMessage(impl.worker_id, "archived", "hi");
      assert.equal(closedByName.ok, false);
      assert.equal(closedByName.delivered, "recipient_closed");

      const closedById = await manager.handlePostMessage(
        impl.worker_id,
        closedWorker.worker_id,
        "hi",
      );
      assert.equal(closedById.ok, false);
      assert.equal(closedById.delivered, "recipient_closed");

      // Main inbox
      const toMain = await manager.handlePostMessage(impl.worker_id, "@main", "status");
      assert.equal(toMain.ok, true);
      assert.equal(toMain.delivered, "main_inbox");
      assert.equal(toMain.resolved_worker_id, "main");
      assert.equal(toMain.resolved_name, "main");

      // Prompt delivered to reviewer includes friendly sender name and worker id
      const revResult = manager.getWorkerResult(rev.worker_id, undefined, "conv-bus");
      assert.match(revResult.final_message, new RegExp(`implementer \\(${impl.worker_id}\\)`));
    } finally {
      await manager.shutdown();
    }
  });

  it("auto-hands off @mentions bidirectionally, deduplicates same-turn post_message, ignores cancelled turns, and enforces hop limit", async () => {
    const manager = createManager({ maxAutoMentionHops: 2 });
    try {
      const impl = await manager.spawnWorker({
        conversation_id: "conv-handoff",
        name: "implementer",
        prompt: "ready",
      });
      const rev = await manager.spawnWorker({
        conversation_id: "conv-handoff",
        name: "reviewer",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(manager, impl.worker_id, "idle"),
        waitForStatus(manager, rev.worker_id, "idle"),
      ]);

      // 1) Same-turn explicit post_message dedup: reviewer must only receive ONE delivered peer_message
      const revDeliveredBefore = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "delivered").length;

      await manager.followUpWorker(
        impl.worker_id,
        "[POST_PEER:reviewer:explicit-only] [REPLY:@reviewer duplicate-mention]",
        false,
        "conv-handoff",
      );
      await waitForStatus(manager, impl.worker_id, "idle");
      await delay(100);
      await waitForStatus(manager, rev.worker_id, "idle");

      const revDeliveredAfter = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "delivered").length;
      assert.equal(revDeliveredAfter - revDeliveredBefore, 1);

      // 2) Bidirectional ping-pong stops at maxAutoMentionHops (2) and emits a warning
      await manager.followUpWorker(
        impl.worker_id,
        "[REPLY:@reviewer PING_PONG]",
        false,
        "conv-handoff",
      );
      await delay(250);
      await Promise.all([
        waitForStatus(manager, impl.worker_id, "idle"),
        waitForStatus(manager, rev.worker_id, "idle"),
      ]);

      const implEvents = manager.pollEvents(impl.worker_id, 0, "conv-handoff").events;
      assert.ok(
        implEvents.some(
          (e) => e.type === "warning" && (e.text ?? "").includes("Auto-mention hop limit (2)"),
        ),
        "expected hop limit warning event on implementer",
      );

      // 3) User follow-up resets hop counter and delivers again
      const revBeforeReset = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "delivered").length;

      await manager.followUpWorker(
        impl.worker_id,
        "[REPLY:@reviewer post-reset-handoff]",
        false,
        "conv-handoff",
      );
      await waitForStatus(manager, impl.worker_id, "idle");
      await delay(100);
      await waitForStatus(manager, rev.worker_id, "idle");

      const revAfterReset = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "delivered").length;
      assert.equal(revAfterReset - revBeforeReset, 1);

      // 4) Cancelled turn does not auto-handoff (even after emitting @reviewer)
      const revBeforeCancel = revAfterReset;
      await manager.followUpWorker(
        impl.worker_id,
        "[SLOW_MENTION:@reviewer]",
        false,
        "conv-handoff",
      );
      await delay(60);
      await manager.interruptWorker(impl.worker_id, undefined, "conv-handoff");
      await delay(80);
      const revAfterCancel = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "delivered").length;
      assert.equal(revAfterCancel, revBeforeCancel);

      // 5) Errored turn clears currentTurnText so stale @reviewer does not bleed into the next turn
      await manager.followUpWorker(
        impl.worker_id,
        "[ERROR_AFTER_CHUNK:@reviewer stale-error-mention]",
        false,
        "conv-handoff",
      );
      await waitForStatus(manager, impl.worker_id, "error");
      await manager.followUpWorker(
        impl.worker_id,
        "[REPLY:clean follow-up]",
        false,
        "conv-handoff",
      );
      await waitForStatus(manager, impl.worker_id, "idle");
      await delay(80);
      const revAfterErrorAndClean = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "delivered").length;
      assert.equal(revAfterErrorAndClean, revBeforeCancel);
    } finally {
      await manager.shutdown();
    }
  });

  it("forwards enableAutoMentionHandoff and maxAutoMentionHops through startDaemon", async () => {
    const runtimeDir = fs.mkdtempSync("/tmp/tether-daemon-opts-");
    const daemon = await startDaemon({
      runtimeDir,
      transport: "unix",
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      enableLoopbackMcp: true,
      enableAutoMentionHandoff: false,
    });
    try {
      const impl = await daemon.manager.spawnWorker({
        conversation_id: "conv-no-auto",
        name: "implementer",
        prompt: "ready",
      });
      const rev = await daemon.manager.spawnWorker({
        conversation_id: "conv-no-auto",
        name: "reviewer",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(daemon.manager, impl.worker_id, "idle"),
        waitForStatus(daemon.manager, rev.worker_id, "idle"),
      ]);
      await daemon.manager.followUpWorker(
        impl.worker_id,
        "[REPLY:@reviewer should-not-handoff]",
        false,
        "conv-no-auto",
      );
      await waitForStatus(daemon.manager, impl.worker_id, "idle");
      await delay(80);
      const revDelivered = daemon.manager
        .pollEvents(rev.worker_id, 0, "conv-no-auto")
        .events.filter((e) => e.type === "peer_message" && e.status === "delivered").length;
      assert.equal(revDelivered, 0);
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

describe("sidebar @mention routing", () => {
  function createSidebarHarness(opts: { canMessage?: boolean } = {}) {
    const html = fs.readFileSync(path.resolve(__dirname, "..", "ui", "sidebar.html"), "utf8");
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    const scriptSource = scriptMatch?.[1];
    assert.ok(scriptSource, "expected inline <script> in ui/sidebar.html");

    const messageListeners: Array<(event: { source: unknown; data: unknown }) => void> = [];
    const postedMessages: Array<{
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
    }> = [];
    const elementsById = new Map<string, Record<string, unknown>>();

    const makeEl = (tag = "div") => {
      const classSet = new Set<string>();
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      const children: Array<Record<string, unknown>> = [];
      const attrs = new Map<string, string>();
      const el: Record<string, unknown> = {
        tagName: tag.toUpperCase(),
        id: "",
        textContent: "",
        innerHTML: "",
        value: "",
        placeholder: "",
        disabled: false,
        className: "",
        selectionStart: 0,
        scrollHeight: 0,
        scrollTop: 0,
        clientHeight: 0,
        style: {},
        dataset: {},
        children,
        listeners,
        classList: {
          add: (...names: string[]) => {
            for (const n of names) classSet.add(n);
          },
          remove: (...names: string[]) => {
            for (const n of names) classSet.delete(n);
          },
          contains: (name: string) => classSet.has(name),
        },
        addEventListener: (type: string, fn: (...args: unknown[]) => void) => {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        dispatch: (type: string, event: Record<string, unknown> = {}) => {
          const list = listeners.get(type) ?? [];
          for (const fn of list) fn(event);
        },
        setAttribute: (name: string, value: string) => {
          attrs.set(name, String(value));
        },
        removeAttribute: (name: string) => {
          attrs.delete(name);
        },
        getAttribute: (name: string) => attrs.get(name) ?? null,
        setSelectionRange: () => {},
        appendChild: (child: Record<string, unknown>) => {
          children.push(child);
          return child;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        closest: () => null,
        focus: () => {},
        remove: () => {},
      };
      return el;
    };

    const parentObj = {
      postMessage: (msg: { id?: number; method?: string; params?: Record<string, unknown> }) => {
        postedMessages.push(msg);
      },
    };

    const docEl = {
      setAttribute: () => {},
      removeAttribute: () => {},
      getAttribute: () => null,
      style: { colorScheme: "", setProperty: () => {}, removeProperty: () => {} },
    };

    const documentObj = {
      documentElement: docEl,
      head: { appendChild: () => {} },
      getElementById: (id: string) => {
        if (!elementsById.has(id)) elementsById.set(id, makeEl());
        return elementsById.get(id);
      },
      createElement: (tag: string) => makeEl(tag),
      createDocumentFragment: () => makeEl("fragment"),
      addEventListener: () => {},
      querySelectorAll: () => [],
    };

    const windowObj: Record<string, unknown> = {
      parent: parentObj,
      addEventListener: (type: string, fn: (event: { source: unknown; data: unknown }) => void) => {
        if (type === "message") messageListeners.push(fn);
      },
      matchMedia: () => ({ matches: true, addEventListener: () => {} }),
    };

    const context = vm.createContext({
      window: windowObj,
      document: documentObj,
      console,
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
      Date,
      Math,
      Map,
      Set,
      Array,
      Object,
      String,
      Number,
      Boolean,
      JSON,
      RegExp,
      Promise,
    });

    vm.runInContext(scriptSource, context);

    const respond = (id: number, result: unknown) => {
      for (const fn of messageListeners) {
        fn({ source: parentObj, data: { jsonrpc: "2.0", id, result } });
      }
    };

    const flush = () => new Promise<void>((r) => setImmediate(r));

    const initMsg = postedMessages.find((m) => m.method === "ui/initialize");
    assert.ok(initMsg?.id, "expected ui/initialize request");
    respond(initMsg.id, {
      hostCapabilities: { message: opts.canMessage ?? true },
      hostContext: { conversationId: "conv-ui" },
    });

    return {
      postedMessages,
      elementsById,
      respond,
      flush,
      getEl: (id: string) => documentObj.getElementById(id) as Record<string, unknown>,
    };
  }

  it("handles composer previews, !hostCapabilities.message guard, direct @worker/@main routing, PERMISSION_PENDING restore, duplicate/closed mention candidates, and peer_message labels", async () => {
    const workers = [
      {
        worker_id: "w-1",
        conversation_id: "conv-ui",
        name: "implementer",
        status: "idle",
        last_seq: 2,
      },
      {
        worker_id: "w-2",
        conversation_id: "conv-ui",
        name: "reviewer",
        status: "running",
        last_seq: 3,
      },
      { worker_id: "w-3", conversation_id: "conv-ui", name: "dup", status: "idle", last_seq: 1 },
      { worker_id: "w-4", conversation_id: "conv-ui", name: "dup", status: "idle", last_seq: 1 },
      {
        worker_id: "w-5",
        conversation_id: "conv-ui",
        name: "closed-one",
        status: "closed",
        last_seq: 1,
      },
    ];

    const harness = createSidebarHarness({ canMessage: true });
    await harness.flush();

    const pollMsg = harness.postedMessages.find(
      (m) => m.method === "tools/call" && (m.params as { name?: string })?.name === "poll_events",
    );
    assert.ok(pollMsg?.id, "expected initial poll_events");
    harness.respond(pollMsg.id, {
      structuredContent: {
        conversation_id: "conv-ui",
        workers,
        active_worker_id: "w-1",
        events: [
          {
            seq: 1,
            ts: new Date().toISOString(),
            type: "peer_message",
            sender: "w-1",
            recipient: "w-2",
            text: "ready for review",
            status: "sent",
          },
        ],
        pending_permissions: [],
        next_seq: 1,
      },
    });
    await harness.flush();

    const promptInput = harness.getEl("promptInput") as {
      value: string;
      selectionStart: number;
      dispatch: (type: string, ev?: Record<string, unknown>) => void;
    };
    const steerBtn = harness.getEl("steerBtn") as {
      title: string;
      disabled: boolean;
      getAttribute: (name: string) => string | null;
    };
    const toast = harness.getEl("toast") as { textContent: string };
    const stream = harness.getEl("stream") as {
      children: Array<{ children: Array<{ innerHTML: string }> }>;
    };
    const mentionPopover = harness.getEl("mentionPopover") as {
      children: Array<{ innerHTML: string }>;
    };

    // 1) peer_message card uses human-readable labels and lifecycle status pill
    const renderedHtml = JSON.stringify(stream.children);
    assert.ok(renderedHtml.includes("implementer → reviewer"), renderedHtml);
    assert.ok(renderedHtml.includes('class=\\"peer-status\\">sent</span>'), renderedHtml);

    // 2) getMentionCandidates filters closed workers and shows duplicate active workers
    promptInput.value = "@";
    promptInput.selectionStart = 1;
    promptInput.dispatch("input");
    const mentionHtml = mentionPopover.children.map((c) => c.innerHTML).join("\n");
    assert.ok(mentionHtml.includes("@main"));
    assert.ok(mentionHtml.includes("@reviewer"));
    assert.ok(mentionHtml.includes("w-3") && mentionHtml.includes("w-4"));
    assert.ok(!mentionHtml.includes("closed-one"));

    // 3) Composer previews update dynamically via icon button title/aria-label
    promptInput.value = "@reviewer please check";
    promptInput.selectionStart = promptInput.value.length;
    promptInput.dispatch("input");
    assert.equal(steerBtn.getAttribute("aria-label"), "Steer → @reviewer");

    promptInput.value = "@main status update";
    promptInput.selectionStart = promptInput.value.length;
    promptInput.dispatch("input");
    assert.equal(steerBtn.getAttribute("aria-label"), "Send to @main");

    promptInput.value = "@dup ambiguous";
    promptInput.selectionStart = promptInput.value.length;
    promptInput.dispatch("input");
    assert.equal(steerBtn.getAttribute("aria-label"), "Ambiguous @ mention");

    // 4) @main routes via ui/message
    promptInput.value = "@main status update";
    promptInput.dispatch("keydown", { key: "Enter", shiftKey: false, preventDefault: () => {} });
    await harness.flush();
    const uiMsg = harness.postedMessages.find((m) => m.method === "ui/message");
    assert.ok(uiMsg, "expected ui/message RPC for @main");
    assert.equal(
      (uiMsg.params as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? "",
      "status update",
    );
    harness.respond(uiMsg.id ?? 0, {});
    await harness.flush();
    assert.equal(toast.textContent, "Sent to @main");

    // 5) @reviewer Enter routes via follow_up_worker while staying on active tab (w-1)
    promptInput.value = "@reviewer ping";
    promptInput.dispatch("keydown", { key: "Enter", shiftKey: false, preventDefault: () => {} });
    await harness.flush();
    const followUp = harness.postedMessages.find(
      (m) =>
        m.method === "tools/call" && (m.params as { name?: string })?.name === "follow_up_worker",
    );
    assert.ok(followUp?.id, "expected follow_up_worker RPC");
    assert.deepEqual(
      { ...((followUp.params as { arguments?: Record<string, unknown> })?.arguments ?? {}) },
      {
        worker_id: "w-2",
        prompt: "ping",
        interrupt: false,
        conversation_id: "conv-ui",
      },
    );
    // Simulate PERMISSION_PENDING rejection -> restores input and shows toast
    harness.respond(followUp.id, {
      isError: true,
      content: [{ type: "text", text: "PERMISSION_PENDING: open permission" }],
    });
    await harness.flush();
    assert.equal(promptInput.value, "@reviewer ping");
    assert.equal(toast.textContent, "@reviewer has a pending permission");

    // 6) @reviewer Cmd+Shift+Enter routes via interrupt_worker
    promptInput.value = "@reviewer urgent";
    promptInput.dispatch("keydown", {
      key: "Enter",
      metaKey: true,
      shiftKey: true,
      preventDefault: () => {},
    });
    await harness.flush();
    const interruptCall = harness.postedMessages.find(
      (m) =>
        m.method === "tools/call" && (m.params as { name?: string })?.name === "interrupt_worker",
    );
    assert.ok(interruptCall?.id, "expected interrupt_worker RPC");
    assert.deepEqual(
      { ...((interruptCall.params as { arguments?: Record<string, unknown> })?.arguments ?? {}) },
      {
        worker_id: "w-2",
        prompt: "urgent",
        conversation_id: "conv-ui",
      },
    );

    // 7) @main Enter / Cmd+Shift+Enter is blocked when !hostCapabilities.message
    const noMsgHarness = createSidebarHarness({ canMessage: false });
    await noMsgHarness.flush();
    const noMsgPoll = noMsgHarness.postedMessages.find(
      (m) => m.method === "tools/call" && (m.params as { name?: string })?.name === "poll_events",
    );
    assert.ok(noMsgPoll?.id);
    noMsgHarness.respond(noMsgPoll.id, {
      structuredContent: {
        conversation_id: "conv-ui",
        workers,
        active_worker_id: "w-1",
        events: [],
        pending_permissions: [],
        next_seq: 0,
      },
    });
    await noMsgHarness.flush();
    const noMsgInput = noMsgHarness.getEl("promptInput") as {
      value: string;
      dispatch: (type: string, ev?: Record<string, unknown>) => void;
    };
    const noMsgToast = noMsgHarness.getEl("toast") as { textContent: string };
    noMsgInput.value = "@main should-stay";
    noMsgInput.dispatch("keydown", { key: "Enter", shiftKey: false, preventDefault: () => {} });
    await noMsgHarness.flush();
    assert.equal(noMsgInput.value, "@main should-stay");
    assert.equal(noMsgToast.textContent, "Main chat messaging is unavailable");
    assert.equal(
      noMsgHarness.postedMessages.some((m) => m.method === "ui/message"),
      false,
    );
  });

  it("restores prompt and toasts error when active-worker interrupt_worker returns isError", async () => {
    const harness = createSidebarHarness({ canMessage: true });
    await harness.flush();

    const pollMsg = harness.postedMessages.find(
      (m) => m.method === "tools/call" && (m.params as { name?: string })?.name === "poll_events",
    );
    assert.ok(pollMsg?.id, "expected initial poll_events");
    harness.respond(pollMsg.id, {
      structuredContent: {
        conversation_id: "conv-ui",
        workers: [
          {
            worker_id: "w-1",
            conversation_id: "conv-ui",
            name: "implementer",
            status: "running",
            last_seq: 2,
          },
        ],
        active_worker_id: "w-1",
        events: [],
        pending_permissions: [],
        next_seq: 2,
      },
    });
    await harness.flush();

    const promptInput = harness.getEl("promptInput") as {
      value: string;
      dispatch: (type: string, ev?: Record<string, unknown>) => void;
    };
    const steerBtn = harness.getEl("steerBtn") as { title: string; disabled: boolean };
    const interruptBtn = harness.getEl("interruptBtn") as { disabled: boolean };
    const toast = harness.getEl("toast") as { textContent: string };

    // 1) isError with message restores prompt, re-renders composer, and toasts error text
    promptInput.value = "urgent follow-up";
    promptInput.dispatch("keydown", {
      key: "Enter",
      metaKey: true,
      shiftKey: true,
      preventDefault: () => {},
    });
    await harness.flush();
    assert.equal(promptInput.value, "");
    const firstInterrupt = harness.postedMessages.find(
      (m) =>
        m.method === "tools/call" && (m.params as { name?: string })?.name === "interrupt_worker",
    );
    assert.ok(firstInterrupt?.id, "expected interrupt_worker RPC");
    assert.deepEqual(
      { ...((firstInterrupt.params as { arguments?: Record<string, unknown> })?.arguments ?? {}) },
      {
        worker_id: "w-1",
        prompt: "urgent follow-up",
        conversation_id: "conv-ui",
      },
    );
    harness.respond(firstInterrupt.id, {
      isError: true,
      content: [{ type: "text", text: "WORKER_CLOSED: already stopped" }],
    });
    await harness.flush();
    assert.equal(promptInput.value, "urgent follow-up");
    assert.equal(toast.textContent, "WORKER_CLOSED: already stopped");
    assert.equal(steerBtn.title, "Steer (Enter)");
    assert.equal(steerBtn.disabled, false);
    assert.equal(interruptBtn.disabled, false);

    // 2) isError without text falls back to "Interrupt failed"
    promptInput.dispatch("keydown", {
      key: "Enter",
      metaKey: true,
      shiftKey: true,
      preventDefault: () => {},
    });
    await harness.flush();
    const interruptCalls = harness.postedMessages.filter(
      (m) =>
        m.method === "tools/call" && (m.params as { name?: string })?.name === "interrupt_worker",
    );
    assert.equal(interruptCalls.length, 2, "expected second interrupt_worker RPC");
    const secondInterrupt = interruptCalls[1];
    assert.ok(secondInterrupt?.id);
    harness.respond(secondInterrupt.id, { isError: true, content: [] });
    await harness.flush();
    assert.equal(promptInput.value, "urgent follow-up");
    assert.equal(toast.textContent, "Interrupt failed");

    // 3) Success clears prompt and toasts "Interrupted & sent"
    promptInput.dispatch("keydown", {
      key: "Enter",
      metaKey: true,
      shiftKey: true,
      preventDefault: () => {},
    });
    await harness.flush();
    const afterSuccessCalls = harness.postedMessages.filter(
      (m) =>
        m.method === "tools/call" && (m.params as { name?: string })?.name === "interrupt_worker",
    );
    assert.equal(afterSuccessCalls.length, 3, "expected third interrupt_worker RPC");
    const thirdInterrupt = afterSuccessCalls[2];
    assert.ok(thirdInterrupt?.id);
    harness.respond(thirdInterrupt.id, { content: [{ type: "text", text: "ok" }] });
    await harness.flush();
    assert.equal(promptInput.value, "");
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(toast.textContent, "Interrupted & sent");
  });

  it("toasts error text or fallback when resolvePermission, applyConfig, or closeActiveWorker returns isError", async () => {
    const harness = createSidebarHarness({ canMessage: true });
    await harness.flush();

    const pollMsg = harness.postedMessages.find(
      (m) => m.method === "tools/call" && (m.params as { name?: string })?.name === "poll_events",
    );
    assert.ok(pollMsg?.id, "expected initial poll_events");
    harness.respond(pollMsg.id, {
      structuredContent: {
        conversation_id: "conv-ui",
        workers: [
          {
            worker_id: "w-1",
            conversation_id: "conv-ui",
            name: "implementer",
            status: "needs_permission",
            mode: "auto",
            last_seq: 2,
          },
        ],
        active_worker_id: "w-1",
        events: [],
        pending_permissions: [
          {
            request_id: "req-1",
            tool_call_id: "tc-1",
            title: "Run command",
            options: [],
            ts: new Date().toISOString(),
          },
        ],
        next_seq: 2,
      },
    });
    await harness.flush();

    const toast = harness.getEl("toast") as { textContent: string };
    const stream = harness.getEl("stream") as {
      children: Array<{
        children: Array<{
          className?: string;
          children: Array<{
            children: Array<{ textContent?: string; onclick?: () => void }>;
          }>;
        }>;
      }>;
    };
    const permPickerBtn = harness.getEl("permPickerBtn") as {
      dispatch: (type: string, ev?: Record<string, unknown>) => void;
    };
    const permPopover = harness.getEl("permPopover") as {
      children: Array<{ onclick?: (ev: { stopPropagation: () => void }) => void }>;
    };
    const switcher = harness.getEl("switcher") as {
      children: Array<{
        children: Array<{
          className: string;
          onclick?: (ev: { stopPropagation: () => void }) => void;
        }>;
      }>;
    };

    const getToolCalls = (name: string) =>
      harness.postedMessages.filter(
        (m) => m.method === "tools/call" && (m.params as { name?: string })?.name === name,
      );

    // 1) resolvePermission: error text, fallback, and success
    const permCard = stream.children[0]?.children.find((c) => c.className === "perm-card");
    const permButtons = permCard?.children[0]?.children ?? [];
    const allowClick = permButtons.find((b) => b.textContent === "Allow")?.onclick;
    const denyClick = permButtons.find((b) => b.textContent === "Deny")?.onclick;
    assert.ok(allowClick, "expected Allow button onclick");
    assert.ok(denyClick, "expected Deny button onclick");

    allowClick();
    await harness.flush();
    let permCalls = getToolCalls("resolve_permission");
    assert.equal(permCalls.length, 1);
    const firstPerm = permCalls[0];
    assert.ok(firstPerm?.id);
    harness.respond(firstPerm.id, {
      isError: true,
      content: [{ type: "text", text: "PERMISSION_NOT_FOUND: already resolved" }],
    });
    await harness.flush();
    assert.equal(toast.textContent, "PERMISSION_NOT_FOUND: already resolved");

    denyClick();
    await harness.flush();
    permCalls = getToolCalls("resolve_permission");
    assert.equal(permCalls.length, 2);
    const secondPerm = permCalls[1];
    assert.ok(secondPerm?.id);
    harness.respond(secondPerm.id, { isError: true, content: [] });
    await harness.flush();
    assert.equal(toast.textContent, "Permission deny failed");

    allowClick();
    await harness.flush();
    permCalls = getToolCalls("resolve_permission");
    assert.equal(permCalls.length, 3);
    const thirdPerm = permCalls[2];
    assert.ok(thirdPerm?.id);
    harness.respond(thirdPerm.id, { content: [{ type: "text", text: "ok" }] });
    await harness.flush();
    assert.equal(toast.textContent, "Permission allow");

    // 2) applyConfig: error text, fallback, and success (with warnings cleared)
    const triggerPermOption = () => {
      permPopover.children.length = 0;
      permPickerBtn.dispatch("click", { stopPropagation: () => {} });
      const onClick = permPopover.children[0]?.onclick;
      assert.ok(onClick, "expected permission mode option button");
      onClick({ stopPropagation: () => {} });
    };

    triggerPermOption();
    await harness.flush();
    let configCalls = getToolCalls("set_worker_config");
    assert.equal(configCalls.length, 1);
    const firstConfig = configCalls[0];
    assert.ok(firstConfig?.id);
    harness.respond(firstConfig.id, {
      isError: true,
      content: [{ type: "text", text: "WORKER_CLOSED: cannot configure closed worker" }],
    });
    await harness.flush();
    assert.equal(toast.textContent, "WORKER_CLOSED: cannot configure closed worker");

    triggerPermOption();
    await harness.flush();
    configCalls = getToolCalls("set_worker_config");
    assert.equal(configCalls.length, 2);
    const secondConfig = configCalls[1];
    assert.ok(secondConfig?.id);
    harness.respond(secondConfig.id, { isError: true, content: [] });
    await harness.flush();
    assert.equal(toast.textContent, "Config update failed");

    triggerPermOption();
    await harness.flush();
    configCalls = getToolCalls("set_worker_config");
    assert.equal(configCalls.length, 3);
    const thirdConfig = configCalls[2];
    assert.ok(thirdConfig?.id);
    harness.respond(thirdConfig.id, {
      structuredContent: { warnings: [] },
      content: [{ type: "text", text: "ok" }],
    });
    await harness.flush();
    assert.equal(toast.textContent, "Config updated");

    // 3) closeWorkerById: error text, fallback, and success
    const clickActiveClose = () => {
      const tab = [...switcher.children]
        .reverse()
        .find((t) => t.children.some((c) => c.className === "pill-close"));
      const closeBtn = tab?.children.find((c) => c.className === "pill-close");
      assert.ok(closeBtn?.onclick, "expected per-tab .pill-close button onclick");
      closeBtn.onclick({ stopPropagation: () => {} });
    };

    clickActiveClose();
    await harness.flush();
    let closeCalls = getToolCalls("close_worker");
    assert.equal(closeCalls.length, 1);
    const firstClose = closeCalls[0];
    assert.ok(firstClose?.id);
    harness.respond(firstClose.id, {
      isError: true,
      content: [{ type: "text", text: "WORKER_NOT_FOUND: missing worker" }],
    });
    await harness.flush();
    assert.equal(toast.textContent, "WORKER_NOT_FOUND: missing worker");

    clickActiveClose();
    await harness.flush();
    closeCalls = getToolCalls("close_worker");
    assert.equal(closeCalls.length, 2);
    const secondClose = closeCalls[1];
    assert.ok(secondClose?.id);
    harness.respond(secondClose.id, { isError: true, content: [] });
    await harness.flush();
    assert.equal(toast.textContent, "Close failed");

    clickActiveClose();
    await harness.flush();
    closeCalls = getToolCalls("close_worker");
    assert.equal(closeCalls.length, 3);
    const thirdClose = closeCalls[2];
    assert.ok(thirdClose?.id);
    harness.respond(thirdClose.id, { content: [{ type: "text", text: "ok" }] });
    await harness.flush();
    assert.equal(toast.textContent, "Worker closed");
  });
});

function runCtl(
  runtimeDir: string,
  args: string[],
  extraEnv?: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, TETHER_RUNTIME_DIR: runtimeDir, ...extraEnv };
    if (!extraEnv || !("ANTIGRAVITY_CONVERSATION_ID" in extraEnv)) {
      delete env.ANTIGRAVITY_CONVERSATION_ID;
    }
    const child = spawn(WORKER_CTL, args, { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function runMcpSession(
  requests: unknown[],
  extraEnv?: Record<string, string>,
): Promise<Array<{ id?: number; result?: unknown }>> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...extraEnv };
    if (!extraEnv || !("ANTIGRAVITY_CONVERSATION_ID" in extraEnv)) {
      delete env.ANTIGRAVITY_CONVERSATION_ID;
    }
    const child = spawn(MCP_BIN, [], { env });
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
    child.on("error", reject);
    child.on("close", () => resolve(out));
    for (const r of requests) {
      child.stdin.write(`${JSON.stringify(r)}\n`);
    }
  });
}

describe("context usage indicator", () => {
  it("tracks valid usage_update notifications, updates across turns, and ignores invalid payloads", async () => {
    const manager = createManager();
    try {
      const worker = await manager.spawnWorker({
        conversation_id: "conv-usage",
        name: "usage-worker",
        prompt: "initial without usage",
      });
      await waitForStatus(manager, worker.worker_id, "idle");

      const initialPoll = manager.pollEvents(worker.worker_id, 0, "conv-usage");
      const initialSummary = initialPoll.workers.find((w) => w.worker_id === worker.worker_id);
      assert.equal(initialSummary?.context_usage, undefined);

      await manager.followUpWorker(
        worker.worker_id,
        "[EMIT_USAGE:53000:200000]",
        false,
        "conv-usage",
      );
      await waitForStatus(manager, worker.worker_id, "idle");

      const afterFirst = manager.pollEvents(worker.worker_id, 0, "conv-usage");
      const firstSummary = afterFirst.workers.find((w) => w.worker_id === worker.worker_id);
      assert.deepEqual(firstSummary?.context_usage, { used: 53000, size: 200000 });

      await manager.followUpWorker(worker.worker_id, "[EMIT_INVALID_USAGE]", false, "conv-usage");
      await waitForStatus(manager, worker.worker_id, "idle");

      const afterInvalid = manager.pollEvents(worker.worker_id, 0, "conv-usage");
      const invalidSummary = afterInvalid.workers.find((w) => w.worker_id === worker.worker_id);
      assert.deepEqual(invalidSummary?.context_usage, { used: 53000, size: 200000 });

      await manager.followUpWorker(
        worker.worker_id,
        "[EMIT_USAGE:184000:200000]",
        false,
        "conv-usage",
      );
      await waitForStatus(manager, worker.worker_id, "idle");

      const afterSecond = manager.pollEvents(worker.worker_id, 0, "conv-usage");
      const secondSummary = afterSecond.workers.find((w) => w.worker_id === worker.worker_id);
      assert.deepEqual(secondSummary?.context_usage, { used: 184000, size: 200000 });
    } finally {
      await manager.shutdown();
    }
  });
});
