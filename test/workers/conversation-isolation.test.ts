import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WorkerError } from "../../src/types.ts";
import { createManager, delay, waitForStatus } from "../helpers/worker-test-utils.ts";

describe("conversation isolation", () => {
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
});
