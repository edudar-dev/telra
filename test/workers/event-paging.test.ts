import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fitEventToBudget, jsonByteLength } from "../../src/workers/event-limits.ts";
import {
  MAX_POLL_MESSAGES_BYTES,
  MAX_TOOL_RESULT_BYTES,
  type WorkerEvent,
} from "../../src/types.ts";
import type { WorkerManager } from "../../src/workers/worker-manager.ts";
import { emitMockSessionUpdate } from "../helpers/session-update.ts";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";
import { createManager, waitForStatus } from "../helpers/worker-test-utils.ts";

const CONVERSATION = "conv-paging";
const OVERSIZED_BYTES = 2 * 1024 * 1024;

interface BusAccess {
  handlePostMessage: (sender: string, recipient: string, body: string) => unknown;
  handlePermissionRequest: (id: number, params: Record<string, unknown>) => Promise<unknown>;
}

async function withIdleWorker(
  run: (manager: WorkerManager, workerId: string, sessionId: string) => void,
): Promise<void> {
  const manager = createManager({ enableLoopbackMcp: false });
  try {
    const spawned = await manager.spawnWorker({
      conversation_id: CONVERSATION,
      name: "noisy",
      prompt: "ready",
    });
    await waitForStatus(manager, spawned.worker_id, "idle");
    const sessionId = manager.listWorkers(CONVERSATION)[0]?.session_id;
    assert.ok(sessionId);
    run(manager, spawned.worker_id, sessionId);
  } finally {
    await manager.shutdown();
  }
}

describe("size-bounded poll_events (#151)", () => {
  it("pages a log larger than the limit without losing or repeating events", async () => {
    await withIdleWorker((manager, workerId, sessionId) => {
      for (let i = 0; i < 100; i += 1) {
        emitMockSessionUpdate(manager, sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: `tc-${i}`,
          title: `Tool #${i}`,
          status: "completed",
          rawOutput: "x".repeat(8 * 1024),
        });
      }
      const seqs: number[] = [];
      let sinceSeq = 0;
      let hasMore = true;
      while (hasMore) {
        const page = manager.pollEvents(workerId, sinceSeq, CONVERSATION);
        assert.ok(jsonByteLength(page) <= MAX_TOOL_RESULT_BYTES);
        assert.ok(page.next_seq > sinceSeq, "each page must advance");
        seqs.push(...page.events.map((e) => e.seq));
        sinceSeq = page.next_seq;
        hasMore = page.has_more === true;
      }
      assert.deepEqual(
        seqs,
        seqs.map((_, i) => i + 1),
      );
      assert.equal(seqs.at(-1), manager.listWorkers(CONVERSATION)[0]?.last_seq);
    });
  });

  it("shrinks a single event that exceeds the whole page budget", () => {
    const oversized: WorkerEvent = {
      seq: 42,
      ts: "2026-12-29T00:00:00.000Z",
      type: "tool_call",
      tool_call_id: "tc-direct",
      status: "completed",
      raw_output: "y".repeat(500_000),
    };
    const fitted = fitEventToBudget(oversized, 4096);
    assert.equal(fitted.seq, 42);
    assert.ok(jsonByteLength(fitted) <= 4096);
    assert.match(JSON.stringify(fitted), /\.\.\. \[truncated \d+ bytes\]/);
  });

  it("delivers a large main inbox over several polls, truncating oversized bodies", async () => {
    await withIdleWorker((manager, workerId) => {
      const bus = manager as unknown as BusAccess;
      bus.handlePostMessage(workerId, "main", "y".repeat(OVERSIZED_BYTES));
      for (let i = 0; i < 20; i += 1) {
        bus.handlePostMessage(workerId, "main", `${i}:${"z".repeat(30 * 1024)}`);
      }
      const delivered: string[] = [];
      for (;;) {
        const poll = manager.pollEvents(workerId, 0, CONVERSATION);
        assert.ok(jsonByteLength(poll) <= MAX_TOOL_RESULT_BYTES);
        if (poll.main_messages.length === 0) break;
        delivered.push(...poll.main_messages.map((m) => m.body));
        manager.ackMainMessages(
          poll.main_messages.map((m) => m.id),
          CONVERSATION,
        );
      }
      assert.equal(delivered.length, 21);
      assert.match(delivered[0] ?? "", /\.\.\. \[truncated \d+ bytes\]$/);
      assert.ok(delivered[1]?.startsWith("0:"));
    });
  });

  it("does not let messages a waiter already took hold back newer ones", async () => {
    await withIdleWorker((manager, workerId) => {
      const bus = manager as unknown as BusAccess;
      const body = "w".repeat(MAX_POLL_MESSAGES_BYTES * 0.6);
      bus.handlePostMessage(workerId, "main", `taken:${body}`);
      // The initial inbox check of a wait takes the oldest message without acking it.
      void manager.waitForEvent({ conversationId: CONVERSATION, mode: "until_message" });
      bus.handlePostMessage(workerId, "main", `new:${body}`);

      const [first] = manager.pollEvents(workerId, 0, CONVERSATION).main_messages;
      assert.ok(first?.body.startsWith("new:"));
      assert.equal(first?.delivered_to_waiter, undefined);
    });
  });

  it("caps the command text of pending permissions", async () => {
    await withIdleWorker((manager, workerId, sessionId) => {
      const bus = manager as unknown as BusAccess;
      for (let i = 0; i < 4; i += 1) {
        void bus.handlePermissionRequest(i, {
          sessionId,
          toolCall: { toolCallId: `tc-${i}`, title: "c".repeat(OVERSIZED_BYTES) },
          options: [],
        });
      }
      const poll = manager.pollEvents(workerId, 0, CONVERSATION);
      assert.ok(jsonByteLength(poll) <= MAX_TOOL_RESULT_BYTES);
      assert.equal(poll.pending_permissions.length, 4);
      assert.match(poll.pending_permissions[0]?.title ?? "", /\.\.\. \[truncated \d+ bytes\]$/);
    });
  });
});

describe("sidebar multi-page event loading (#151)", () => {
  it("loads the full history across back-to-back polls when has_more is true and stops if cursor stalls", async () => {
    const convId = "conv-pages";
    const harness = createSidebarHarness({ autoInit: true, conversationId: convId });
    await harness.flush();

    const getPolls = () =>
      harness.postedMessages.filter(
        (m) => m.method === "tools/call" && (m.params as { name?: string }).name === "poll_events",
      );

    // Summary-only open_workers_pane tool result (no events, no next_seq) must not advance cursor.
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: convId,
          workers: [{ worker_id: "w-1", name: "long-worker", status: "idle" }],
          active_worker_id: "w-1",
        },
      },
    });
    await harness.flush();

    const poll1 = getPolls().at(-1);
    assert.ok(poll1 && typeof poll1.id === "number");
    assert.equal((poll1.params as { arguments?: { since_seq?: number } }).arguments?.since_seq, 0);

    // Page 1 (has_more: true) triggers an immediate next poll with since_seq: 2.
    harness.respond(poll1.id, {
      structuredContent: {
        conversation_id: convId,
        workers: [{ worker_id: "w-1", name: "long-worker", status: "idle" }],
        active_worker_id: "w-1",
        events: [
          { seq: 1, ts: "2026-12-29T00:00:01.000Z", type: "user_prompt", text: "first prompt" },
          { seq: 2, ts: "2026-12-29T00:00:02.000Z", type: "assistant_chunk", text: "part 1 " },
        ],
        pending_permissions: [],
        next_seq: 2,
        has_more: true,
        main_messages: [],
      },
    });
    await harness.flush();

    assert.equal(getPolls().length, 2);
    const poll2 = getPolls().at(-1);
    assert.ok(poll2 && typeof poll2.id === "number");
    assert.equal((poll2.params as { arguments?: { since_seq?: number } }).arguments?.since_seq, 2);

    // Page 2 (has_more: false) finishes loading history.
    harness.respond(poll2.id, {
      structuredContent: {
        conversation_id: convId,
        workers: [{ worker_id: "w-1", name: "long-worker", status: "idle" }],
        active_worker_id: "w-1",
        events: [
          { seq: 3, ts: "2026-12-29T00:00:03.000Z", type: "assistant_chunk", text: "part 2" },
        ],
        pending_permissions: [],
        next_seq: 3,
        has_more: false,
        main_messages: [],
      },
    });
    await harness.flush();

    assert.equal(getPolls().length, 2);
    const stream = harness.elementsById.get("stream") as {
      children: Array<{
        children: Array<{
          textContent?: string;
          innerHTML?: string;
          children?: Array<{ textContent?: string; innerHTML?: string }>;
        }>;
      }>;
    };
    const rendered = JSON.stringify(stream.children);
    assert.match(rendered, /first prompt/);
    assert.match(rendered, /part 1 part 2/);

    // Guard: if a server reports has_more: true without advancing next_seq, do not tight-loop.
    harness.runPollTimer();
    await harness.flush();
    assert.equal(getPolls().length, 3);
    const poll3 = getPolls().at(-1);
    assert.ok(poll3 && typeof poll3.id === "number");
    harness.respond(poll3.id, {
      structuredContent: {
        conversation_id: convId,
        workers: [{ worker_id: "w-1", name: "long-worker", status: "idle" }],
        active_worker_id: "w-1",
        events: [],
        pending_permissions: [],
        next_seq: 3,
        has_more: true,
        main_messages: [],
      },
    });
    await harness.flush();
    assert.equal(getPolls().length, 3);
  });
});
