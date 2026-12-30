import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { WorkerError } from "../src/types.ts";
import type { WorkerRegistry } from "../src/worker-registry.ts";
import { createManager, delay, waitForStatus } from "./helpers/worker-test-utils.ts";

describe("telra state machine", () => {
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
      assert.doesNotMatch(res.final_message, /\[cancelled\]/);
      assert.match(res.final_message, /echo:replacement-task/);

      const allTurnsRes = manager.getWorkerResult(spawned.worker_id, undefined, undefined, true);
      assert.match(allTurnsRes.final_message, /\[cancelled\]/);
      assert.match(allTurnsRes.final_message, /echo:replacement-task/);
    } finally {
      await manager.shutdown();
    }
  });

  it("returns only the latest turn by default across follow-ups and mid-turn streaming, and supports allTurns", async () => {
    const manager = createManager();
    try {
      const spawned = await manager.spawnWorker({
        name: "turns-test",
        prompt: "[REPLY:turn:one\nline-1b]",
      });
      await waitForStatus(manager, spawned.worker_id, "idle");
      assert.equal(manager.getWorkerResult(spawned.worker_id).final_message, "turn:one\nline-1b");

      await manager.followUpWorker(spawned.worker_id, "[REPLY:turn:two\nline-2b]");
      await waitForStatus(manager, spawned.worker_id, "idle");

      const latest = manager.getWorkerResult(spawned.worker_id);
      assert.equal(latest.final_message, "turn:two\nline-2b");
      assert.equal(manager.getWorkerResult(spawned.worker_id, 1).final_message, "line-2b");

      const full = manager.getWorkerResult(spawned.worker_id, undefined, undefined, true);
      assert.equal(full.final_message, "turn:one\nline-1b\n\nturn:two\nline-2b");

      // While a third turn is actively streaming text, default shows only the in-progress turn
      let onEvent: ((id: string, ev: { type: string; text?: string }) => void) | undefined;
      let timer: NodeJS.Timeout | undefined;
      const workingChunk = new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Timed out waiting for mid-turn assistant_chunk"));
        }, 3_000);
        onEvent = (id: string, ev: { type: string; text?: string }) => {
          if (
            id === spawned.worker_id &&
            ev.type === "assistant_chunk" &&
            ev.text === "working..."
          ) {
            resolve();
          }
        };
        manager.on("worker_event", onEvent);
      });
      try {
        await manager.followUpWorker(spawned.worker_id, "[SLOW_TASK]");
        await workingChunk;
      } finally {
        if (timer) clearTimeout(timer);
        if (onEvent) manager.off("worker_event", onEvent);
      }
      const midLatest = manager.getWorkerResult(spawned.worker_id);
      assert.equal(midLatest.status, "running");
      assert.equal(midLatest.final_message, "working...");

      const midFull = manager.getWorkerResult(spawned.worker_id, undefined, undefined, true);
      assert.equal(midFull.final_message, "turn:one\nline-1b\n\nturn:two\nline-2b\n\nworking...");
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

  it("clears and cancels pendingPermissions when ACP process exits and drops stale responses on restart", async () => {
    const exitAfterPermScript = `
const readline = require("node:readline");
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
    if (msg.params?.configId === "mode" && msg.params?.value === "plan") {
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "session/prompt") {
    const sessionId = msg.params?.sessionId;
    const text = msg.params?.prompt?.[0]?.text || "";
    if (text === "[ASK_PERMISSION]") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: "perm-exit-1",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "tc-1", title: "Needs approval" },
          options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
        },
      }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fresh-ok" } } },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }
  } else if (msg.id === "perm-exit-1") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STALE_PERM:" + JSON.stringify(msg) } } },
    }) + "\\n");
  }
});
`;
    const manager = createManager({
      acpCommand: process.execPath,
      acpArgs: ["-e", exitAfterPermScript],
    });
    try {
      const first = await manager.spawnWorker({
        name: "crash-perm-worker",
        prompt: "[ASK_PERMISSION]",
      });
      await waitForStatus(manager, first.worker_id, "needs_permission");

      assert.equal(manager.pollEvents(first.worker_id, 0).pending_permissions.length, 1);

      // Crash the ACP child process while permission is still pending.
      await assert.rejects(
        () => manager.setWorkerConfig(first.worker_id, { mode: "plan" }),
        (err: unknown) =>
          err instanceof WorkerError && err.code === "MODE_SET_FAILED" && err.statusCode === 502,
      );
      await waitForStatus(manager, first.worker_id, "error");

      const afterExitPoll = manager.pollEvents(first.worker_id, 0);
      assert.deepEqual(afterExitPoll.pending_permissions, []);
      assert.equal(
        manager.listWorkers().find((w) => w.worker_id === first.worker_id)?.pending_permissions,
        0,
      );
      assert.ok(
        afterExitPoll.events.some(
          (e) =>
            e.type === "permission_resolved" &&
            e.request_id === "perm-exit-1" &&
            e.decision === "cancelled" &&
            e.status === "cancelled",
        ),
      );
      assert.throws(
        () => manager.resolvePermission(first.worker_id, "perm-exit-1", "allow"),
        (err: unknown) =>
          err instanceof WorkerError &&
          err.code === "PERMISSION_NOT_FOUND" &&
          err.statusCode === 404,
      );

      // Spawning a new worker restarts the ACP child process; no stale response should reach it.
      const second = await manager.spawnWorker({
        name: "restarted-worker",
        prompt: "fresh-task",
      });
      await waitForStatus(manager, second.worker_id, "idle");
      const secondResult = manager.getWorkerResult(second.worker_id);
      assert.equal(secondResult.final_message, "fresh-ok");
      assert.doesNotMatch(secondResult.final_message, /STALE_PERM/);
    } finally {
      await manager.shutdown();
    }
  });
});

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

describe("main inbox wakeup delivery", () => {
  it("populates sender_name, marks delivered_to_waiter only when consumed by a waiter, and scopes ackMainMessages", async () => {
    const manager = createManager();
    try {
      const wA = await manager.spawnWorker({
        conversation_id: "conv-wake-a",
        name: "impl-a",
        prompt: "ready",
      });
      const wB = await manager.spawnWorker({
        conversation_id: "conv-wake-b",
        name: "impl-b",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(manager, wA.worker_id, "idle"),
        waitForStatus(manager, wB.worker_id, "idle"),
      ]);

      // 1) Stopped main chat (no active waiter): delivered_to_waiter is absent, sender_name populated
      const postA = await manager.handlePostMessage(wA.worker_id, "main", "work complete");
      assert.equal(postA.ok, true);
      const pollA = manager.pollEvents(undefined, 0, "conv-wake-a");
      assert.equal(pollA.main_messages.length, 1);
      assert.equal(pollA.main_messages[0]?.sender, wA.worker_id);
      assert.equal(pollA.main_messages[0]?.sender_name, "impl-a");
      assert.equal(pollA.main_messages[0]?.delivered_to_waiter, undefined);

      // pollEvents is non-destructive so failed ui/message delivery preserves main_inbox
      const pollA2 = manager.pollEvents(undefined, 0, "conv-wake-a");
      assert.equal(pollA2.main_messages.length, 1);

      // 2) Active waiter watching conv-wake-b receives msgB -> marked delivered_to_waiter: true
      const waitPromise = manager.waitForEvent({
        conversationId: "conv-wake-b",
        ids: [wB.worker_id],
        mode: "until_message",
        timeoutSec: 5,
      });
      const postB = await manager.handlePostMessage(wB.worker_id, "main", "handled by waiter");
      const waitRes = await waitPromise;
      assert.equal(waitRes.reason, "main_message");
      assert.equal(waitRes.message?.id, postB.message_id);

      const pollB = manager.pollEvents(undefined, 0, "conv-wake-b");
      assert.equal(pollB.main_messages.length, 1);
      assert.equal(pollB.main_messages[0]?.delivered_to_waiter, true);

      // 3) Cross-conversation ack cannot remove another conversation's message
      const wrongAck = manager.ackMainMessages([postA.message_id], "conv-wake-b");
      assert.deepEqual(wrongAck, { acked_ids: [], remaining: 1 });
      assert.equal(manager.pollEvents(undefined, 0, "conv-wake-a").main_messages.length, 1);

      // Unscoped ack cannot remove a scoped message
      const unscopedAck = manager.ackMainMessages([postA.message_id]);
      assert.deepEqual(unscopedAck, { acked_ids: [], remaining: 0 });
      assert.equal(manager.pollEvents(undefined, 0, "conv-wake-a").main_messages.length, 1);

      // Matching conversation ack removes only that message and drops unread count
      const goodAck = manager.ackMainMessages([postA.message_id], "conv-wake-a");
      assert.deepEqual(goodAck, { acked_ids: [postA.message_id], remaining: 0 });
      const afterAck = manager.pollEvents(undefined, 0, "conv-wake-a");
      assert.equal(afterAck.main_messages.length, 0);
      assert.equal(
        afterAck.workers.find((w) => w.worker_id === wA.worker_id)?.unread_main_messages,
        0,
      );

      // conv-wake-b message remains untouched
      assert.equal(manager.pollEvents(undefined, 0, "conv-wake-b").main_messages.length, 1);
    } finally {
      await manager.shutdown();
    }
  });

  it("queues @main auto-mention messages with sender_name and without delivered_to_waiter when main is stopped", async () => {
    const manager = createManager();
    try {
      const worker = await manager.spawnWorker({
        conversation_id: "conv-auto-main",
        name: "reviewer",
        prompt: "Review complete @main ready to merge",
      });
      await waitForStatus(manager, worker.worker_id, "idle");
      await delay(50);

      const poll = manager.pollEvents(undefined, 0, "conv-auto-main");
      assert.equal(poll.main_messages.length, 1);
      assert.equal(poll.main_messages[0]?.sender, worker.worker_id);
      assert.equal(poll.main_messages[0]?.sender_name, "reviewer");
      assert.equal(poll.main_messages[0]?.delivered_to_waiter, undefined);
      assert.match(poll.main_messages[0]?.body ?? "", /@main ready to merge/);
    } finally {
      await manager.shutdown();
    }
  });
});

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
});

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
    const bus = mcpList.find((s) => s.name === "telra_bus");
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

  it("queues peer messages and rejects follow-up/steer while applyOrderedConfig is in flight", async () => {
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

      // Follow-up (non-interrupt and interrupt), steer, and interrupt must reject while starting.
      for (const action of [
        () => manager.followUpWorker(starting.worker_id, "fu-false", false, "conv-start-queue"),
        () => manager.followUpWorker(starting.worker_id, "fu-true", true, "conv-start-queue"),
        () =>
          manager.steerWorker(starting.worker_id, "steer-msg", {
            conversationId: "conv-start-queue",
          }),
        () => manager.interruptWorker(starting.worker_id, "int-prompt", "conv-start-queue"),
        () => manager.interruptWorker(starting.worker_id, undefined, "conv-start-queue"),
      ]) {
        await assert.rejects(
          action,
          (err: unknown) =>
            err instanceof WorkerError && err.code === "WORKER_STARTING" && err.statusCode === 409,
        );
      }

      // Status must remain "starting" after rejected interrupt/follow-up/steer calls.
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
