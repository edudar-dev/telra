import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSidebarHarness, pollPayload, pollWorker } from "../helpers/sidebar-harness.ts";

describe("sidebar waiting screen", () => {
  it("waits instead of auto-attaching a sole conversation, and binds immediately on host tool-input", async () => {
    const harness = createSidebarHarness();
    await harness.answerInit();

    const firstPoll = harness.toolCalls("poll_events")[0];
    assert.ok(firstPoll, "expected initial unscoped poll_events call");
    assert.equal(firstPoll.params.arguments.conversation_id, undefined);

    // Respond with a single available conversation -> must stay in waiting state (no silent auto-attach)
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: firstPoll.id,
      result: {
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
              conversation_id: "conv-sole",
              worker_count: 1,
              active_count: 1,
              pending_permissions: 0,
              worker_names: ["auditor"],
              last_activity_at: new Date().toISOString(),
            },
          ],
        },
      },
    });
    await new Promise((r) => setImmediate(r));

    const switchBtn = harness.elementsById.get("switchConvBtn") as {
      style: Record<string, string>;
      listeners: Map<string, Array<() => void>>;
    };
    const stream = harness.elementsById.get("stream") as {
      children: Array<{
        className?: string;
        innerHTML?: string;
        children: Array<{
          className?: string;
          children: Array<{ className?: string; textContent?: string; onclick?: () => void }>;
        }>;
      }>;
    };
    assert.equal(switchBtn.style.display, "none");
    const composerWrap = harness.getEl("composerWrap") as { style: Record<string, string> };
    const promptInput = harness.getEl("promptInput") as { disabled: boolean };
    const steerBtn = harness.getEl("steerBtn") as { disabled: boolean };
    const interruptBtn = harness.getEl("interruptBtn") as { disabled: boolean };
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    const waiting = stream.children.at(-1);
    assert.equal(waiting?.className, "empty");
    assert.match(waiting?.innerHTML ?? "", /Waiting for sub-agents in this conversation/);
    const browseBtn = waiting?.children[0]?.children[0];
    assert.equal(browseBtn?.textContent, "Select another conversation (1)");

    const pollsBeforeHost = harness.toolCalls("poll_events");
    assert.equal(pollsBeforeHost.length, 1);

    // Host sends conversation_id via tool-input -> binds and polls scoped immediately
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: { conversation_id: "conv-sole" } },
    });
    await new Promise((r) => setImmediate(r));

    assert.equal(switchBtn.style.display, "none");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    const scopedPoll = harness.toolCalls("poll_events").at(-1);
    assert.equal(scopedPoll?.params.arguments.conversation_id, "conv-sole");

    // Composer appears once the scoped conversation reports an active worker
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: scopedPoll?.id,
      result: {
        structuredContent: {
          conversation_id: "conv-sole",
          workers: [
            {
              worker_id: "w-sole",
              name: "sole-worker",
              status: "running",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-sole",
          events: [],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(composerWrap.style.display, "");
    assert.equal(promptInput.disabled, false);

    // Clicking switchConvBtn while host-scoped must be a no-op
    const pollCountBefore = harness.postedMessages.length;
    for (const fn of switchBtn.listeners.get("click") ?? []) fn();
    assert.equal(harness.postedMessages.length, pollCountBefore);
    assert.equal(switchBtn.style.display, "none");
  });

  it("keeps composer hidden and @main send disabled on waiting screen, and closes mention popover on host detach", async () => {
    const harness = createSidebarHarness({ autoInit: true, canMessage: true });
    await harness.flush();
    const waitingScreen = () =>
      pollPayload(null, { main_messages: [], available_conversations: [] });
    const composerWrap = harness.getEl("composerWrap") as { style: Record<string, string> };
    const promptInput = harness.getEl("promptInput") as {
      value: string;
      disabled: boolean;
      selectionStart: number;
      dispatch: (type: string) => void;
    };
    const steerBtn = harness.getEl("steerBtn") as { disabled: boolean };
    const interruptBtn = harness.getEl("interruptBtn") as { disabled: boolean };
    const mentionPopover = harness.getEl("mentionPopover") as {
      classList: { contains: (name: string) => boolean };
    };

    harness.sendToolResult(waitingScreen());

    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);

    // Even if input is programmatically populated with @main while canMessage is true, #steerBtn stays disabled
    promptInput.value = "@main hello";
    promptInput.selectionStart = promptInput.value.length;
    promptInput.dispatch("input");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(mentionPopover.classList.contains("open"), false);

    // Attach to a scoped conversation with no workers -> composer stays hidden and @main stays disabled
    harness.sendToolResult(pollPayload("conv-attached", { main_messages: [] }));
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(mentionPopover.classList.contains("open"), false);

    // clearConversationCache() cleared promptInput on attach; re-populate @main to verify the guard on the scoped empty screen
    promptInput.value = "@main hello";
    promptInput.selectionStart = promptInput.value.length;
    promptInput.dispatch("input");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(mentionPopover.classList.contains("open"), false);

    // Spawning an active worker restores composer; closing the last worker hides it and closes mention popover
    harness.sendToolResult(
      pollPayload("conv-attached", {
        workers: [pollWorker("w-1", "worker-1", { status: "running" })],
        active_worker_id: "w-1",
        next_seq: 1,
        main_messages: [],
      }),
    );
    assert.equal(composerWrap.style.display, "");
    assert.equal(promptInput.disabled, false);

    promptInput.value = "@";
    promptInput.selectionStart = 1;
    promptInput.dispatch("input");
    assert.equal(mentionPopover.classList.contains("open"), true);

    harness.sendToolResult(
      pollPayload("conv-attached", {
        workers: [pollWorker("w-1", "worker-1", { status: "closed" })],
        active_worker_id: null,
        next_seq: 1,
        main_messages: [],
      }),
    );
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(mentionPopover.classList.contains("open"), false);
    const emptyScopedStream = harness.getEl("stream") as { children: Array<{ innerHTML: string }> };
    assert.match(
      emptyScopedStream.children.at(-1)?.innerHTML ?? "",
      /No workers in this conversation yet/,
    );

    // Spawning another worker restores composer; host-detaching back to waiting hides it and closes mention popover
    harness.sendToolResult(
      pollPayload("conv-attached", {
        workers: [pollWorker("w-2", "worker-2", { status: "running" })],
        active_worker_id: "w-2",
        next_seq: 1,
        main_messages: [],
      }),
    );
    assert.equal(composerWrap.style.display, "");
    assert.equal(promptInput.disabled, false);

    promptInput.value = "@";
    promptInput.selectionStart = 1;
    promptInput.dispatch("input");
    assert.equal(mentionPopover.classList.contains("open"), true);

    harness.sendToolResult(waitingScreen());
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(promptInput.value, "");
    assert.equal(mentionPopover.classList.contains("open"), false);
  });
});
