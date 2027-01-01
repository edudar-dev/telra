import { AGENT_CHOICES } from "../e2e/fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";

describe("sidebar failed composer and worker actions", () => {
  it("restores prompt and toasts error when active-worker interrupt_worker returns isError", async () => {
    const harness = createSidebarHarness({ autoInit: true, canMessage: true });
    await harness.flush();

    await harness.answerPoll({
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
    });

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
    const firstInterrupt = harness.toolCalls("interrupt_worker")[0];
    assert.ok(firstInterrupt?.id, "expected interrupt_worker RPC");
    assert.deepEqual(
      { ...firstInterrupt.params.arguments },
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
    const interruptCalls = harness.toolCalls("interrupt_worker");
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
    const afterSuccessCalls = harness.toolCalls("interrupt_worker");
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

    await harness.answerPoll({
      conversation_id: "conv-ui",
      workers: [
        {
          worker_id: "w-1",
          conversation_id: "conv-ui",
          name: "implementer",
          status: "needs_permission",
          mode: "auto",
          config_options: AGENT_CHOICES,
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
    });

    const toast = harness.getEl("toast") as { textContent: string };
    const stream = harness.getEl("stream") as {
      children: Array<{
        className?: string;
        children: Array<{
          children: Array<{ className?: string; textContent?: string; onclick?: () => void }>;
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

    // 1) resolvePermission: error text, fallback, and success
    const permCard = stream.children.find((c) => c.className === "perm-card");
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
    let permCalls = harness.toolCalls("resolve_permission");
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
    permCalls = harness.toolCalls("resolve_permission");
    assert.equal(permCalls.length, 2);
    const secondPerm = permCalls[1];
    assert.ok(secondPerm?.id);
    harness.respond(secondPerm.id, { isError: true, content: [] });
    await harness.flush();
    assert.equal(toast.textContent, "Could not send your decision");

    selectAllowClick();
    submitClick();
    await harness.flush();
    permCalls = harness.toolCalls("resolve_permission");
    assert.equal(permCalls.length, 3);
    const thirdPerm = permCalls[2];
    assert.ok(thirdPerm?.id);
    harness.respond(thirdPerm.id, { content: [{ type: "text", text: "ok" }] });
    await harness.flush();
    assert.equal(toast.textContent, "Allowed this time");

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
    let configCalls = harness.toolCalls("set_worker_config");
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
    configCalls = harness.toolCalls("set_worker_config");
    assert.equal(configCalls.length, 2);
    const secondConfig = configCalls[1];
    assert.ok(secondConfig?.id);
    harness.respond(secondConfig.id, { isError: true, content: [] });
    await harness.flush();
    assert.equal(toast.textContent, "Config update failed");

    triggerPermOption();
    await harness.flush();
    configCalls = harness.toolCalls("set_worker_config");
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
    let closeCalls = harness.toolCalls("close_worker");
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
    closeCalls = harness.toolCalls("close_worker");
    assert.equal(closeCalls.length, 2);
    const secondClose = closeCalls[1];
    assert.ok(secondClose?.id);
    harness.respond(secondClose.id, { isError: true, content: [] });
    await harness.flush();
    assert.equal(toast.textContent, "Close failed");

    clickActiveClose();
    await harness.flush();
    closeCalls = harness.toolCalls("close_worker");
    assert.equal(closeCalls.length, 3);
    const thirdClose = closeCalls[2];
    assert.ok(thirdClose?.id);
    harness.respond(thirdClose.id, { content: [{ type: "text", text: "ok" }] });
    await harness.flush();
    assert.equal(toast.textContent, "Worker closed");
  });
});
