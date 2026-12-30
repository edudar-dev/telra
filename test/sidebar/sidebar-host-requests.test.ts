import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";

const CONVERSATION_ID = "conv-teardown";
const TEARDOWN_ID = 700;
const UNKNOWN_ID = 701;
const METHOD_NOT_FOUND = -32601;

type Harness = ReturnType<typeof createSidebarHarness>;

const toolCalls = (harness: Harness, name: string) =>
  harness.postedMessages.filter(
    (m) => m.method === "tools/call" && (m.params as { name?: string }).name === name,
  );

const mainSends = (harness: Harness) =>
  harness.postedMessages.filter((m) => m.method === "ui/message");

const repliesTo = (harness: Harness, id: number) =>
  harness.postedMessages
    .filter((m) => m.id === id && m.method === undefined)
    // Replies are built inside the sandbox realm; copy them so deep equality can compare.
    .map((m) => JSON.parse(JSON.stringify(m)) as Record<string, unknown>);

const teardown = (harness: Harness) =>
  harness.sendFromHost({
    jsonrpc: "2.0",
    id: TEARDOWN_ID,
    method: "ui/resource-teardown",
    params: {},
  });

const respondToLatestPoll = async (harness: Harness, extra: Record<string, unknown> = {}) => {
  const id = toolCalls(harness, "poll_events").at(-1)?.id;
  assert.ok(id);
  harness.respond(id, {
    structuredContent: {
      conversation_id: CONVERSATION_ID,
      workers: [{ worker_id: "w-1", name: "reviewer", status: "running" }],
      active_worker_id: "w-1",
      events: [],
      pending_permissions: [],
      next_seq: 0,
      ...extra,
    },
  });
  await harness.flush();
};

const startPolling = async () => {
  const harness = createSidebarHarness({ autoInit: true, conversationId: CONVERSATION_ID });
  await harness.flush();
  return harness;
};

const mainMessages = ["m-1", "m-2"].map((id) => ({
  id,
  conversation_id: CONVERSATION_ID,
  from: "w-1",
  content: "done",
}));

describe("sidebar resource teardown", () => {
  it("stops every timer and then replies with an empty result", async () => {
    const harness = await startPolling();
    await respondToLatestPoll(harness);
    harness.runPollTimer();
    await harness.flush();

    teardown(harness);

    assert.deepEqual(repliesTo(harness, TEARDOWN_ID), [
      { jsonrpc: "2.0", id: TEARDOWN_ID, result: {} },
    ]);
    assert.deepEqual(harness.pendingPollDelays(), []);
    assert.equal(harness.activeIntervalCount(), 0);
    assert.equal(harness.armedRpcTimeoutCount(), 0);
  });

  it("schedules no poll when an in-flight one resolves afterwards", async () => {
    const harness = await startPolling();
    teardown(harness);
    await respondToLatestPoll(harness);

    assert.deepEqual(harness.pendingPollDelays(), []);
    assert.equal(toolCalls(harness, "poll_events").length, 1);
  });

  it("does not poll again on later host notifications", async () => {
    const harness = await startPolling();
    await respondToLatestPoll(harness);
    teardown(harness);

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: { conversation_id: "conv-other" } },
    });
    await harness.flush();

    assert.equal(toolCalls(harness, "poll_events").length, 1);
    assert.deepEqual(harness.pendingPollDelays(), []);
  });

  it("never starts polling when initialization finishes afterwards", async () => {
    const harness = createSidebarHarness();
    const initId = harness.postedMessages.find((m) => m.method === "ui/initialize")?.id;
    assert.ok(initId);

    teardown(harness);
    harness.respond(initId, { hostContext: { conversationId: CONVERSATION_ID } });
    await harness.flush();

    assert.equal(toolCalls(harness, "poll_events").length, 0);
    assert.equal(harness.activeIntervalCount(), 0);
  });

  it("acknowledges an in-flight @main message but forwards no more", async () => {
    const harness = await startPolling();
    await respondToLatestPoll(harness, { main_messages: mainMessages });
    const sendId = mainSends(harness)[0]?.id;
    assert.ok(sendId);

    teardown(harness);
    harness.respond(sendId, {});
    await harness.flush();

    assert.equal(mainSends(harness).length, 1);
    assert.equal(toolCalls(harness, "ack_main_messages").length, 1);
    assert.equal(harness.armedRpcTimeoutCount(), 0);
  });
});

describe("sidebar unknown host messages", () => {
  it("answers an unknown request with method not found", () => {
    const harness = createSidebarHarness();
    harness.sendFromHost({ jsonrpc: "2.0", id: UNKNOWN_ID, method: "ui/unknown" });

    assert.deepEqual(repliesTo(harness, UNKNOWN_ID), [
      {
        jsonrpc: "2.0",
        id: UNKNOWN_ID,
        error: { code: METHOD_NOT_FOUND, message: "Method not found: ui/unknown" },
      },
    ]);
  });

  it("ignores an unknown notification", () => {
    const harness = createSidebarHarness();
    const before = harness.postedMessages.length;
    harness.sendFromHost({ jsonrpc: "2.0", method: "ui/notifications/unknown" });

    assert.equal(harness.postedMessages.length, before);
  });
});

describe("sidebar host bridge", () => {
  it("answers only messages sent by the host window", () => {
    const harness = createSidebarHarness();
    const ping = { jsonrpc: "2.0", id: 901, method: "ping" };
    const replies = () => harness.postedMessages.filter((message) => message.id === ping.id).length;

    harness.sendFrom({}, ping);
    assert.equal(replies(), 0);

    harness.sendFromHost(ping);
    assert.equal(replies(), 1);
  });
});
