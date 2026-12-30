import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createManager, delay, waitForStatus } from "../helpers/worker-test-utils.ts";

const SHORT_WAIT_SEC = 0.1;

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

  it("returns each queued message to only one wait", async () => {
    const manager = createManager();
    try {
      const conv = "conv-consecutive-waits";
      const worker = await manager.spawnWorker({
        conversation_id: conv,
        name: "impl",
        prompt: "ready",
      });
      await waitForStatus(manager, worker.worker_id, "idle");
      const first = await manager.handlePostMessage(worker.worker_id, "main", "first");
      const second = await manager.handlePostMessage(worker.worker_id, "main", "second");

      const wait = () =>
        manager.waitForEvent({
          conversationId: conv,
          mode: "until_message",
          timeoutSec: SHORT_WAIT_SEC,
        });
      assert.equal((await wait()).message?.id, first.message_id);
      assert.equal((await wait()).message?.id, second.message_id);
      assert.equal((await wait()).reason, "timeout");

      // Delivered messages stay queued until acknowledged, without masking worker state
      assert.equal(manager.getMainMessages(false, conv).length, 2);
      const idle = await manager.waitForEvent({ conversationId: conv, timeoutSec: SHORT_WAIT_SEC });
      assert.equal(idle.reason, "worker_idle");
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
