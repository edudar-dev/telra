import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";

describe("sidebar conversation picker", () => {
  it("shows waiting fallback by default, opens picker only on explicit action, supports Back and Switch detach", async () => {
    const harness = createSidebarHarness();
    await harness.answerInit();

    const getLastPoll = () => harness.toolCalls("poll_events").at(-1);

    const p1 = getLastPoll();
    assert.ok(p1);
    const nowIso = new Date().toISOString();
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: p1.id,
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
              conversation_id: "conv-a",
              worker_count: 1,
              active_count: 1,
              pending_permissions: 0,
              worker_names: ["alpha"],
              last_activity_at: nowIso,
            },
            {
              conversation_id: "conv-b",
              worker_count: 2,
              active_count: 0,
              pending_permissions: 1,
              worker_names: ["beta-1", "beta-2"],
              last_activity_at: nowIso,
            },
          ],
        },
      },
    });
    await new Promise((r) => setImmediate(r));

    const stream = harness.elementsById.get("stream") as {
      children: Array<{
        className?: string;
        children: Array<{
          className?: string;
          children: Array<{
            className?: string;
            textContent?: string;
            onclick?: () => void;
            children?: Array<{ onclick?: () => void; textContent?: string }>;
          }>;
        }>;
      }>;
    };
    const waiting = stream.children.at(-1);
    assert.equal(waiting?.className, "empty");
    const browseBtn = waiting?.children[0]?.children[0];
    assert.equal(browseBtn?.textContent, "Select another conversation (2)");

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
    // Waiting state hides composer, disables controls, and closes mention popover
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(mentionPopover.classList.contains("open"), false);
    // With no tabs, switch button or warnings, the top bar has nothing to show
    const topbar = harness.getEl("topbar") as { style: Record<string, string> };
    assert.equal(topbar.style.display, "none");

    // Open picker explicitly -> shows 2 sessions, Back button, and keeps composer hidden
    browseBtn?.onclick?.();
    await new Promise((r) => setImmediate(r));

    let picker = stream.children.at(-1);
    assert.equal(picker?.className, "empty-picker");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    const backBtn = picker?.children[0]?.children[0]?.children?.[1];
    assert.equal(backBtn?.textContent, "Back");
    assert.equal(picker?.children[1]?.children.length, 2);

    // Clicking Back returns to waiting state and keeps composer hidden
    backBtn?.onclick?.();
    await new Promise((r) => setImmediate(r));
    assert.equal(stream.children.at(-1)?.className, "empty");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);

    // Re-open picker and click second conversation -> manually attaches, shows switchConvBtn and composer
    stream.children.at(-1)?.children[0]?.children[0]?.onclick?.();
    await new Promise((r) => setImmediate(r));
    picker = stream.children.at(-1);
    assert.equal(composerWrap.style.display, "none");
    const convList = picker?.children[1];
    convList?.children[1]?.onclick?.();
    await new Promise((r) => setImmediate(r));

    const switchBtn = harness.elementsById.get("switchConvBtn") as {
      style: Record<string, string>;
      listeners: Map<string, Array<() => void>>;
    };
    assert.equal(switchBtn.style.display, "inline-flex");
    assert.equal(topbar.style.display, "");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    const p2 = getLastPoll();
    assert.equal(p2?.params.arguments.conversation_id, "conv-b");

    // Resolve p2 with an active worker -> composer appears, open mention popover, then manually detach -> opens picker directly even with 1 conv, hides composer and closes popover
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: p2?.id,
      result: {
        structuredContent: {
          conversation_id: "conv-b",
          workers: [
            {
              worker_id: "w-b",
              name: "beta",
              status: "running",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-b",
          events: [],
          pending_permissions: [],
          next_seq: 1,
          main_messages: [],
        },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(composerWrap.style.display, "");
    assert.equal(promptInput.disabled, false);

    promptInput.value = "@";
    promptInput.selectionStart = 1;
    promptInput.dispatch("input");
    assert.equal(mentionPopover.classList.contains("open"), true);

    for (const fn of switchBtn.listeners.get("click") ?? []) fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(switchBtn.style.display, "none");
    assert.equal(promptInput.value, "");
    assert.equal(mentionPopover.classList.contains("open"), false);

    const p3 = getLastPoll();
    assert.equal(p3?.params.arguments.conversation_id, undefined);
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: p3?.id,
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
              conversation_id: "conv-a",
              worker_count: 1,
              active_count: 1,
              pending_permissions: 0,
              worker_names: ["alpha"],
              last_activity_at: nowIso,
            },
          ],
        },
      },
    });
    await new Promise((r) => setImmediate(r));

    // Must remain detached showing picker instead of auto-attaching, with composer hidden
    assert.equal(switchBtn.style.display, "none");
    assert.equal(stream.children.at(-1)?.className, "empty-picker");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(mentionPopover.classList.contains("open"), false);
    assert.equal(getLastPoll()?.id, p3?.id);

    // If available_conversations becomes empty, picker collapses back to waiting state with composer still hidden
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: null,
          workers: [],
          active_worker_id: null,
          events: [],
          pending_permissions: [],
          next_seq: 0,
          main_messages: [],
          available_conversations: [],
        },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(stream.children.at(-1)?.className, "empty");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(mentionPopover.classList.contains("open"), false);
  });
});
