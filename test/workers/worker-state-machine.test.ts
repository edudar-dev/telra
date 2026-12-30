import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WorkerError } from "../../src/types.ts";
import { createManager, delay, waitForStatus } from "../helpers/worker-test-utils.ts";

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
