import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assembleSidebarHtml } from "../src/sidebar-html.ts";
import { createSidebarHarness } from "./helpers/sidebar-harness.ts";

describe("sidebar peer messages", () => {
  it("styles peer messages by lifecycle status and shows agent names with IDs only on duplicates", async () => {
    const html = assembleSidebarHtml();
    assert.doesNotMatch(html, /\.msg-card\.peer\s*\{[^}]*var\(--accent-bg\)/s);
    assert.match(html, /\.msg-card\.peer\.peer-queued\s*\{[^}]*var\(--warning-bg\)/s);
    assert.match(html, /\.msg-card\.peer\.peer-delivered\s*\{[^}]*var\(--success-bg\)/s);
    assert.match(html, /\.msg-card\.peer\.peer-blocked\s*\{[^}]*var\(--danger-bg\)/s);

    const harness = createSidebarHarness();
    await harness.answerInit();

    const sendWorkersAndEvents = (
      workers: Array<Record<string, unknown>>,
      events: Array<Record<string, unknown>>,
      nextSeq: number,
    ) => {
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          structuredContent: {
            conversation_id: "conv-peer",
            workers,
            active_worker_id: "w-1",
            events,
            pending_permissions: [],
            next_seq: nextSeq,
          },
        },
      });
    };

    // Unique names: show agent names without IDs
    sendWorkersAndEvents(
      [
        {
          worker_id: "w-1",
          name: "test-writer",
          status: "idle",
          model: "gemini-neon",
          thought_level: "medium",
          mode: "auto",
          last_seq: 3,
        },
        {
          worker_id: "w-2",
          name: "perf-profiler",
          status: "running",
          model: "gemini-carbon",
          thought_level: "medium",
          mode: "auto",
          last_seq: 1,
        },
      ],
      [
        {
          seq: 1,
          type: "peer_message",
          sender: "w-1",
          recipient: "w-2",
          status: "sent",
          text: "first",
        },
        {
          seq: 2,
          type: "peer_message",
          sender: "w-2",
          recipient: "w-1",
          status: "queued",
          text: "second",
        },
        {
          seq: 3,
          type: "peer_message",
          sender: "w-2",
          recipient: "w-1",
          status: "delivered",
          text: "third",
        },
        {
          seq: 4,
          type: "peer_message",
          sender: "w-2",
          recipient: "w-1",
          status: "blocked",
          text: "fourth",
        },
        {
          seq: 5,
          type: "peer_message",
          sender: "w-2",
          recipient: "w-1",
          status: "dropped",
          text: "fifth",
        },
      ],
      5,
    );

    const stream = harness.elementsById.get("stream") as {
      children: Array<{ className: string; innerHTML: string }>;
    };
    const cards1 = stream.children ?? [];
    assert.equal(cards1.length, 5);
    assert.equal(cards1[0]?.className, "msg-card peer peer-sent");
    assert.match(cards1[0]?.innerHTML ?? "", /test-writer → perf-profiler/);
    assert.doesNotMatch(cards1[0]?.innerHTML ?? "", /w-1|w-2/);
    assert.equal(cards1[1]?.className, "msg-card peer peer-queued");
    assert.match(cards1[1]?.innerHTML ?? "", /perf-profiler → test-writer/);
    assert.equal(cards1[2]?.className, "msg-card peer peer-delivered");
    assert.equal(cards1[3]?.className, "msg-card peer peer-blocked");
    assert.match(cards1[3]?.innerHTML ?? "", />blocked</);
    assert.equal(cards1[4]?.className, "msg-card peer peer-blocked");
    assert.match(cards1[4]?.innerHTML ?? "", />dropped</);

    // Duplicate name added for "test-writer": append IDs only for duplicated names
    sendWorkersAndEvents(
      [
        {
          worker_id: "w-1",
          name: "test-writer",
          status: "idle",
          model: "gemini-neon",
          thought_level: "medium",
          mode: "auto",
          last_seq: 3,
        },
        {
          worker_id: "w-2",
          name: "perf-profiler",
          status: "running",
          model: "gemini-carbon",
          thought_level: "medium",
          mode: "auto",
          last_seq: 1,
        },
        {
          worker_id: "w-3",
          name: "test-writer",
          status: "idle",
          model: "gemini-neon",
          thought_level: "medium",
          mode: "auto",
          last_seq: 1,
        },
      ],
      [],
      5,
    );

    const cards2 = stream.children ?? [];
    assert.match(cards2[0]?.innerHTML ?? "", /test-writer \(w-1\) → perf-profiler/);
    assert.doesNotMatch(cards2[0]?.innerHTML ?? "", /perf-profiler \(w-2\)/);
  });
});
