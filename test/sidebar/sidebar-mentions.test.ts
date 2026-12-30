import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSidebarHarness, pollPayload } from "../helpers/sidebar-harness.ts";

describe("sidebar @mention routing", () => {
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
  const peerMessage = {
    seq: 1,
    ts: new Date().toISOString(),
    type: "peer_message",
    sender: "w-1",
    recipient: "w-2",
    text: "ready for review",
    status: "sent",
  };

  const openConversation = async (canMessage: boolean, events: Array<typeof peerMessage>) => {
    const harness = createSidebarHarness({ autoInit: true, canMessage });
    await harness.flush();
    await harness.answerPoll(
      pollPayload("conv-ui", { workers, active_worker_id: "w-1", events, next_seq: events.length }),
    );
    const promptInput = harness.getEl("promptInput") as {
      value: string;
      selectionStart: number;
      dispatch: (type: string, ev?: Record<string, unknown>) => void;
    };
    const toast = harness.getEl("toast") as { textContent: string };
    const typePrompt = (text: string) => {
      promptInput.value = text;
      promptInput.selectionStart = text.length;
      promptInput.dispatch("input");
    };
    return { harness, promptInput, toast, typePrompt };
  };

  it("labels a peer_message card with worker names and its lifecycle status", async () => {
    const { harness } = await openConversation(true, [peerMessage]);
    const stream = harness.getEl("stream") as {
      children: Array<{ children: Array<{ innerHTML: string }> }>;
    };

    const renderedHtml = JSON.stringify(stream.children);
    assert.ok(renderedHtml.includes("implementer → reviewer"), renderedHtml);
    assert.ok(renderedHtml.includes('class=\\"peer-status\\">sent</span>'), renderedHtml);
  });

  it("offers open workers as @mention candidates, telling duplicate names apart by ID", async () => {
    const { harness, typePrompt } = await openConversation(true, [peerMessage]);
    const mentionPopover = harness.getEl("mentionPopover") as {
      children: Array<{ innerHTML: string }>;
    };

    typePrompt("@");
    const mentionHtml = mentionPopover.children.map((c) => c.innerHTML).join("\n");
    assert.ok(mentionHtml.includes("@main"));
    assert.ok(mentionHtml.includes("@reviewer"));
    assert.ok(mentionHtml.includes("w-3") && mentionHtml.includes("w-4"));
    assert.ok(!mentionHtml.includes("closed-one"));
  });

  it("previews the @mention target on the steer button's aria-label", async () => {
    const { harness, typePrompt } = await openConversation(true, [peerMessage]);
    const steerBtn = harness.getEl("steerBtn") as {
      getAttribute: (name: string) => string | null;
    };

    typePrompt("@reviewer please check");
    assert.equal(steerBtn.getAttribute("aria-label"), "Steer → @reviewer");

    typePrompt("@main status update");
    assert.equal(steerBtn.getAttribute("aria-label"), "Send to @main");

    typePrompt("@dup ambiguous");
    assert.equal(steerBtn.getAttribute("aria-label"), "Ambiguous @ mention");
  });

  it("sends an @main prompt through ui/message", async () => {
    const { harness, promptInput, toast } = await openConversation(true, [peerMessage]);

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
  });

  it("follows up an @worker prompt on Enter and restores it on PERMISSION_PENDING", async () => {
    const { harness, promptInput, toast } = await openConversation(true, [peerMessage]);

    // The active tab stays on w-1.
    promptInput.value = "@reviewer ping";
    promptInput.dispatch("keydown", { key: "Enter", shiftKey: false, preventDefault: () => {} });
    await harness.flush();
    const followUp = harness.toolCalls("follow_up_worker")[0];
    assert.ok(followUp?.id, "expected follow_up_worker RPC");
    assert.deepEqual(
      { ...followUp.params.arguments },
      { worker_id: "w-2", prompt: "ping", interrupt: false, conversation_id: "conv-ui" },
    );
    harness.respond(followUp.id, {
      isError: true,
      content: [{ type: "text", text: "PERMISSION_PENDING: open permission" }],
    });
    await harness.flush();
    assert.equal(promptInput.value, "@reviewer ping");
    assert.equal(toast.textContent, "@reviewer has a pending permission");
  });

  it("interrupts the @worker on Cmd+Shift+Enter", async () => {
    const { harness, promptInput } = await openConversation(true, [peerMessage]);

    promptInput.value = "@reviewer urgent";
    promptInput.dispatch("keydown", {
      key: "Enter",
      metaKey: true,
      shiftKey: true,
      preventDefault: () => {},
    });
    await harness.flush();
    const interruptCall = harness.toolCalls("interrupt_worker")[0];
    assert.ok(interruptCall?.id, "expected interrupt_worker RPC");
    assert.deepEqual(
      { ...interruptCall.params.arguments },
      { worker_id: "w-2", prompt: "urgent", conversation_id: "conv-ui" },
    );
  });

  it("keeps an @main prompt when the host cannot send messages", async () => {
    const { harness, promptInput, toast } = await openConversation(false, []);

    promptInput.value = "@main should-stay";
    promptInput.dispatch("keydown", { key: "Enter", shiftKey: false, preventDefault: () => {} });
    await harness.flush();
    assert.equal(promptInput.value, "@main should-stay");
    assert.equal(toast.textContent, "Main chat messaging is unavailable");
    assert.equal(
      harness.postedMessages.some((m) => m.method === "ui/message"),
      false,
    );
  });
});
