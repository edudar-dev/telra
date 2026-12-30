import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";

describe("sidebar main_inbox wakeup forwarding", () => {
  const getUiMessages = (
    posted: Array<{ id?: number; method?: string; params?: Record<string, unknown> }>,
  ) => posted.filter((m) => m.method === "ui/message");

  const getAckCalls = (harness: ReturnType<typeof createSidebarHarness>) =>
    harness.toolCalls("ack_main_messages");

  it("forwards eligible main_messages to ui/message with sender label, deduplicates across polls, and acks after success", async () => {
    const harness = createSidebarHarness({
      autoInit: true,
      canMessage: true,
      conversationId: "conv-ui",
    });
    await harness.flush();

    const msg = {
      id: "msg-1",
      conversation_id: "conv-ui",
      sender: "w-1",
      sender_name: "impl",
      body: "ready for review",
      ts: new Date().toISOString(),
    };
    const payload = {
      conversation_id: "conv-ui",
      workers: [{ worker_id: "w-1", name: "impl", status: "idle", last_seq: 1 }],
      active_worker_id: "w-1",
      events: [],
      pending_permissions: [],
      next_seq: 1,
      main_messages: [msg],
    };

    harness.sendToolResult(payload);
    // Second poll while first ui/message is still in flight must NOT send a duplicate
    harness.sendToolResult(payload);
    await harness.flush();

    const uiMsgs = getUiMessages(harness.postedMessages);
    assert.equal(uiMsgs.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(uiMsgs[0]?.params)), {
      role: "user",
      content: [{ type: "text", text: "[Message from impl (w-1)]\nready for review" }],
    });
    assert.equal(getAckCalls(harness).length, 0);

    // Resolve ui/message -> triggers ack_main_messages scoped to conv-ui
    assert.ok(uiMsgs[0]?.id);
    harness.respond(uiMsgs[0].id, {});
    await harness.flush();

    const ackCalls = getAckCalls(harness);
    assert.equal(ackCalls.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(ackCalls[0]?.params?.arguments)), {
      conversation_id: "conv-ui",
      message_ids: ["msg-1"],
    });

    // A poll arriving while ack_main_messages is still in flight must NOT fire a duplicate ack
    harness.sendToolResult(payload);
    await harness.flush();
    assert.equal(getUiMessages(harness.postedMessages).length, 1);
    assert.equal(getAckCalls(harness).length, 1);

    // Fail the first ack response transiently -> next poll retries ack ONLY without re-sending ui/message
    assert.ok(ackCalls[0]?.id);
    harness.respond(ackCalls[0].id, { isError: true });
    await harness.flush();

    harness.sendToolResult(payload);
    await harness.flush();

    assert.equal(getUiMessages(harness.postedMessages).length, 1);
    const ackCallsAfter = getAckCalls(harness);
    assert.equal(ackCallsAfter.length, 2);
    assert.ok(ackCallsAfter[1]?.id);
    harness.respond(ackCallsAfter[1].id, {
      structuredContent: { acked_ids: ["msg-1"], remaining: 0 },
    });
    await harness.flush();

    // Even if a stale payload arrives again, msg-1 is never sent or acked again
    harness.sendToolResult(payload);
    await harness.flush();
    assert.equal(getUiMessages(harness.postedMessages).length, 1);
    assert.equal(getAckCalls(harness).length, 2);
  });

  it("enforces hostCapabilities.message guard, conversation scoping, and delivered_to_waiter skip", async () => {
    // 1) hostCapabilities.message = false -> never forwards or acks
    const noCap = createSidebarHarness({
      autoInit: true,
      canMessage: false,
      conversationId: "conv-nocap",
    });
    await noCap.flush();
    noCap.sendToolResult({
      conversation_id: "conv-nocap",
      workers: [],
      active_worker_id: null,
      events: [],
      pending_permissions: [],
      next_seq: 0,
      main_messages: [
        {
          id: "msg-nocap",
          conversation_id: "conv-nocap",
          sender: "w-1",
          body: "keep in inbox",
          ts: new Date().toISOString(),
        },
      ],
    });
    await noCap.flush();
    assert.equal(getUiMessages(noCap.postedMessages).length, 0);
    assert.equal(getAckCalls(noCap).length, 0);

    // 2) Cross-conversation message and delivered_to_waiter message are ignored
    const scoped = createSidebarHarness({
      autoInit: true,
      canMessage: true,
      conversationId: "conv-scope",
    });
    await scoped.flush();
    scoped.sendToolResult({
      conversation_id: "conv-scope",
      workers: [],
      active_worker_id: null,
      events: [],
      pending_permissions: [],
      next_seq: 0,
      main_messages: [
        {
          id: "msg-other-conv",
          conversation_id: "conv-other",
          sender: "w-x",
          body: "wrong conv",
          ts: new Date().toISOString(),
        },
        {
          id: "msg-waiter",
          conversation_id: "conv-scope",
          sender: "w-1",
          body: "already delivered to wait",
          ts: new Date().toISOString(),
          delivered_to_waiter: true,
        },
      ],
    });
    await scoped.flush();
    assert.equal(getUiMessages(scoped.postedMessages).length, 0);
    assert.equal(getAckCalls(scoped).length, 0);

    // 3) Unscoped response (conversation_id: null) never forwards
    const unscoped = createSidebarHarness({ autoInit: false });
    const initMsg = unscoped.postedMessages.find((m) => m.method === "ui/initialize");
    assert.ok(initMsg?.id);
    unscoped.respond(initMsg.id, { hostCapabilities: { message: true }, hostContext: {} });
    await unscoped.flush();
    unscoped.sendToolResult({
      conversation_id: null,
      workers: [],
      active_worker_id: null,
      events: [],
      pending_permissions: [],
      next_seq: 0,
      main_messages: [
        {
          id: "msg-unscoped",
          conversation_id: "",
          sender: "w-1",
          body: "should not forward",
          ts: new Date().toISOString(),
        },
      ],
    });
    await unscoped.flush();
    assert.equal(getUiMessages(unscoped.postedMessages).length, 0);
    assert.equal(getAckCalls(unscoped).length, 0);

    // 4) Manual fallback picker scope (scopeSource === "manual") must neither forward nor ack
    const manual = createSidebarHarness({ autoInit: false });
    const manualInit = manual.postedMessages.find((m) => m.method === "ui/initialize");
    assert.ok(manualInit?.id);
    manual.respond(manualInit.id, { hostCapabilities: { message: true }, hostContext: {} });
    await manual.flush();

    const manualFirstPoll = manual.toolCalls("poll_events").at(-1);
    assert.ok(manualFirstPoll?.id);
    manual.respond(manualFirstPoll.id, {
      structuredContent: {
        conversation_id: null,
        workers: [],
        active_worker_id: null,
        events: [],
        pending_permissions: [],
        next_seq: 0,
        main_messages: [],
        available_conversations: [
          {
            conversation_id: "conv-manual",
            worker_count: 1,
            active_count: 0,
            pending_permissions: 0,
            worker_names: ["other"],
            last_activity_at: new Date().toISOString(),
          },
        ],
      },
    });
    await manual.flush();

    const stream = manual.elementsById.get("stream") as {
      children: Array<{
        children: Array<{
          children: Array<{ onclick?: () => void }>;
          onclick?: () => void;
        }>;
      }>;
    };
    stream.children.at(-1)?.children[0]?.children[0]?.onclick?.();
    await manual.flush();
    stream.children.at(-1)?.children[1]?.children[0]?.onclick?.();
    await manual.flush();

    const manualScopedPoll = manual.toolCalls("poll_events").at(-1);
    assert.equal(manualScopedPoll?.params.arguments.conversation_id, "conv-manual");
    manual.respond(manualScopedPoll.id, {
      structuredContent: {
        conversation_id: "conv-manual",
        workers: [{ worker_id: "w-m", name: "other", status: "idle", last_seq: 1 }],
        active_worker_id: "w-m",
        events: [],
        pending_permissions: [],
        next_seq: 1,
        main_messages: [
          {
            id: "msg-manual-other",
            conversation_id: "conv-manual",
            sender: "w-m",
            sender_name: "other",
            body: "must not leak into host chat",
            ts: new Date().toISOString(),
          },
        ],
      },
    });
    await manual.flush();
    assert.equal(getUiMessages(manual.postedMessages).length, 0);
    assert.equal(getAckCalls(manual).length, 0);
  });

  it("preserves failed ui/message delivery in main_inbox without acking and applies retry backoff", async () => {
    const harness = createSidebarHarness({
      autoInit: true,
      canMessage: true,
      conversationId: "conv-fail",
    });
    await harness.flush();

    const payload = {
      conversation_id: "conv-fail",
      workers: [{ worker_id: "w-1", name: "impl", status: "idle", last_seq: 1 }],
      active_worker_id: "w-1",
      events: [],
      pending_permissions: [],
      next_seq: 1,
      main_messages: [
        {
          id: "msg-fail",
          conversation_id: "conv-fail",
          sender: "w-1",
          sender_name: "impl",
          body: "quota hit",
          ts: new Date().toISOString(),
        },
      ],
    };

    harness.sendToolResult(payload);
    await harness.flush();

    const firstMsg = getUiMessages(harness.postedMessages)[0];
    assert.ok(firstMsg?.id);
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: firstMsg.id,
      error: { code: -32000, message: "quota exhausted" },
    });
    await harness.flush();

    // Must NOT ack a failed ui/message
    assert.equal(getAckCalls(harness).length, 0);

    // Immediate next poll should back off rather than hammering the host
    harness.sendToolResult(payload);
    await harness.flush();
    assert.equal(getUiMessages(harness.postedMessages).length, 1);
    assert.equal(getAckCalls(harness).length, 0);
  });
});
