import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSidebarHarness } from "./helpers/sidebar-harness.ts";

describe("sidebar @mention routing", () => {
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

    const harness = createSidebarHarness({ autoInit: true, canMessage: true });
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
    const noMsgHarness = createSidebarHarness({ autoInit: true, canMessage: false });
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
    const harness = createSidebarHarness({ autoInit: true, canMessage: true });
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
    const harness = createSidebarHarness({ autoInit: true, canMessage: true });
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
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow" },
              { optionId: "reject_once", kind: "reject_once", name: "Deny" },
            ],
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
            children: Array<{ className?: string; textContent?: string; onclick?: () => void }>;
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
    const permChoices = permCard?.children[0]?.children ?? [];
    const permActions = permCard?.children[1]?.children ?? [];
    const selectDenyClick = permChoices[1]?.onclick;
    const selectAllowClick = permChoices[0]?.onclick;
    const submitClick = permActions.find((b) =>
      String(b.className || "").includes("perm-submit-btn"),
    )?.onclick;
    const skipClick = permActions.find((b) => b.textContent === "Skip")?.onclick;
    assert.ok(selectAllowClick && selectDenyClick, "expected choice buttons onclick");
    assert.ok(submitClick && skipClick, "expected Skip and Submit button onclick");

    submitClick();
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

    selectDenyClick();
    submitClick();
    await harness.flush();
    permCalls = getToolCalls("resolve_permission");
    assert.equal(permCalls.length, 2);
    const secondPerm = permCalls[1];
    assert.ok(secondPerm?.id);
    harness.respond(secondPerm.id, { isError: true, content: [] });
    await harness.flush();
    assert.equal(toast.textContent, "Permission reject_once failed");

    selectAllowClick();
    submitClick();
    await harness.flush();
    permCalls = getToolCalls("resolve_permission");
    assert.equal(permCalls.length, 3);
    const thirdPerm = permCalls[2];
    assert.ok(thirdPerm?.id);
    harness.respond(thirdPerm.id, { content: [{ type: "text", text: "ok" }] });
    await harness.flush();
    assert.equal(toast.textContent, "Permission allow_once");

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
