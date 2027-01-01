import { AGENT_CHOICES } from "../e2e/fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";

describe("sidebar context window popover", () => {
  it("toggles on click, updates live, dismisses on outside click/Escape/missing usage, and never shows quota", () => {
    const harness = createSidebarHarness({ autoInit: true, conversationId: "conv-ctx" });
    const sendPoll = (workers: Array<Record<string, unknown>>) => {
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          structuredContent: {
            conversation_id: "conv-ctx",
            workers,
            active_worker_id: workers[0]?.worker_id ?? null,
            events: [],
            pending_permissions: [],
            next_seq: 1,
          },
        },
      });
    };

    const ctxBtn = harness.getEl("contextUsage") as {
      style: Record<string, string>;
      dataset: Record<string, string>;
      focusCalls?: number;
      focus: () => void;
      getAttribute: (k: string) => string | null;
      dispatch: (type: string, ev?: Record<string, unknown>) => void;
    };
    let focused = 0;
    ctxBtn.focus = () => {
      focused += 1;
    };
    const ctxPopover = harness.getEl("contextPopover") as {
      innerHTML: string;
      dataset: Record<string, string>;
      classList: { contains: (name: string) => boolean };
    };
    const modelPopover = harness.getEl("modelPopover") as {
      classList: { contains: (name: string) => boolean };
    };
    const modelBtn = harness.getEl("modelPickerBtn") as {
      dispatch: (type: string, ev?: Record<string, unknown>) => void;
    };

    sendPoll([
      {
        worker_id: "w-1",
        name: "worker-1",
        status: "running",
        config_options: AGENT_CHOICES,
        model: "gemini-neon",
        thought_level: "medium",
        mode: "auto",
        last_seq: 1,
        context_usage: { used: 143700, size: 512000 },
      },
    ]);

    assert.equal(ctxBtn.style.display, "");
    assert.equal(ctxBtn.getAttribute("aria-expanded"), "false");
    assert.equal(ctxPopover.classList.contains("open"), false);

    // Open model popover first, then click contextUsage -> closes model popover and opens context popover
    modelBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(modelPopover.classList.contains("open"), true);
    ctxBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(modelPopover.classList.contains("open"), false);
    assert.equal(ctxPopover.classList.contains("open"), true);
    assert.equal(ctxBtn.getAttribute("aria-expanded"), "true");
    assert.equal(ctxPopover.dataset.level, "normal");
    assert.match(ctxPopover.innerHTML, /Context Window/);
    assert.match(ctxPopover.innerHTML, /28% used/);
    assert.match(ctxPopover.innerHTML, /143\.7K of 512K tokens/);
    assert.match(ctxPopover.innerHTML, /Used/);
    assert.match(ctxPopover.innerHTML, /Free/);
    assert.match(ctxPopover.innerHTML, /368\.3K/);
    assert.doesNotMatch(ctxPopover.innerHTML, /Weekly limit|5h limit|Gemini Models|Quota/i);

    // Live poll update refreshes open popover in place (including >100% clamping)
    sendPoll([
      {
        worker_id: "w-1",
        name: "worker-1",
        status: "running",
        config_options: AGENT_CHOICES,
        model: "gemini-neon",
        thought_level: "medium",
        mode: "auto",
        last_seq: 2,
        context_usage: { used: 1048576, size: 1000000 },
      },
    ]);
    assert.equal(ctxPopover.classList.contains("open"), true);
    assert.equal(ctxPopover.dataset.level, "high");
    assert.match(ctxPopover.innerHTML, /105% used/);
    assert.match(ctxPopover.innerHTML, /1M of 1M tokens/);
    assert.match(ctxPopover.innerHTML, /aria-valuenow="100"/);

    // Escape closes popover and restores focus to #contextUsage
    harness.dispatchDoc("keydown", { key: "Escape" });
    assert.equal(ctxPopover.classList.contains("open"), false);
    assert.equal(ctxBtn.getAttribute("aria-expanded"), "false");
    assert.equal(focused, 1);

    // Open again, then outside click closes popover
    ctxBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(ctxPopover.classList.contains("open"), true);
    harness.dispatchDoc("click", { target: harness.getEl("stream") });
    assert.equal(ctxPopover.classList.contains("open"), false);

    // Open again, then click toggle closes popover
    ctxBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(ctxPopover.classList.contains("open"), true);
    ctxBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(ctxPopover.classList.contains("open"), false);

    // Open again, then absent context_usage closes popover and hides button
    ctxBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(ctxPopover.classList.contains("open"), true);
    sendPoll([
      {
        worker_id: "w-1",
        name: "worker-1",
        status: "running",
        config_options: AGENT_CHOICES,
        model: "gemini-neon",
        thought_level: "medium",
        mode: "auto",
        last_seq: 3,
      },
    ]);
    assert.equal(ctxPopover.classList.contains("open"), false);
    assert.equal(ctxBtn.style.display, "none");
  });
});
