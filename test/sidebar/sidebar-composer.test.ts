import { AGENT_CHOICES } from "../e2e/fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";

describe("sidebar model picker and composer", () => {
  it("uses unique SVG mask/filter IDs across model selector trigger and popover rows", async () => {
    const harness = createSidebarHarness();
    await harness.answerInit();

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-svg",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              config_options: AGENT_CHOICES,
              model: "gemini-carbon",
              thought_level: "high",
              mode: "auto",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-1",
          events: [],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

    const modelPickerBtn = harness.elementsById.get("modelPickerBtn") as {
      listeners: Map<string, Array<(e: { stopPropagation: () => void }) => void>>;
    };
    for (const fn of modelPickerBtn.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }

    const modelPickerLabel = harness.elementsById.get("modelPickerLabel") as {
      innerHTML: string;
    };
    const modelPopover = harness.elementsById.get("modelPopover") as {
      children: Array<{ children: Array<{ innerHTML?: string }> }>;
    };

    const triggerHtml = String(modelPickerLabel.innerHTML);
    const popoverRowHtmls = modelPopover.children[0]?.children
      .map((c) => String(c.innerHTML || ""))
      .filter((h) => h.includes("sparkle-icon"));
    assert.ok(popoverRowHtmls);
    assert.equal(popoverRowHtmls.length, 4, "expected 4 model rows with sparkle icons");

    const allSnippets = [triggerHtml, ...popoverRowHtmls];
    const seenIds = new Set<string>();
    for (const snippet of allSnippets) {
      const defIds = Array.from(snippet.matchAll(/\bid="([^"]+)"/g), (m) => m[1] ?? "").filter(
        Boolean,
      );
      const refIds = Array.from(snippet.matchAll(/url\(#([^)]+)\)/g), (m) => m[1] ?? "").filter(
        Boolean,
      );
      assert.ok(defIds.length > 0, `expected SVG def IDs in ${snippet}`);
      assert.ok(refIds.length > 0, `expected SVG url(#...) refs in ${snippet}`);
      const localDefSet = new Set(defIds);
      for (const refId of refIds) {
        assert.ok(
          localDefSet.has(refId),
          `url(#${refId}) must reference an ID defined in the same SVG`,
        );
      }
      for (const defId of defIds) {
        assert.equal(
          seenIds.has(defId),
          false,
          `duplicate SVG id "${defId}" would break rendering when popover is display:none`,
        );
        seenIds.add(defId);
      }
    }
    assert.equal(seenIds.size, 5 * 8);
  });

  it("opens effort flyout on model row hover, aligns it to the hovered row, and commits selections cleanly", async () => {
    const harness = createSidebarHarness();
    await harness.answerInit();

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-picker",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              config_options: AGENT_CHOICES,
              model: "gemini-carbon",
              thought_level: "high",
              mode: "auto",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-1",
          events: [],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

    type MockRow = {
      innerHTML: string;
      className: string;
      offsetTop: number;
      style: Record<string, string>;
      children: MockRow[];
      classList: { contains: (name: string) => boolean };
      onmouseenter?: () => void;
      onmouseleave?: () => void;
      onclick?: (e: { stopPropagation: () => void }) => void;
    };

    const modelPickerBtn = harness.elementsById.get("modelPickerBtn") as {
      listeners: Map<string, Array<(e: { stopPropagation: () => void }) => void>>;
    };
    const modelPopover = harness.elementsById.get("modelPopover") as MockRow;

    // Open popover
    for (const fn of modelPickerBtn.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    assert.equal(modelPopover.classList.contains("open"), true);

    const modelRows = modelPopover.children[0]?.children.filter((c) =>
      c.innerHTML.includes("sparkle-icon"),
    );
    const flyout = modelPopover.children.find((c) => c.classList.contains("effort-flyout"));
    assert.ok(modelRows);
    assert.equal(modelRows.length, 4);
    assert.ok(flyout, "expected effort-flyout container");

    // Flyout is closed until a model row is hovered
    assert.equal(flyout.classList.contains("open"), false);

    // Active model (Gemini Carbon, index 1) shows checkmark; inactive rows show chevron
    const neonRow = modelRows[0];
    const carbonRow = modelRows[1];
    const hydrogenRow = modelRows[3];
    assert.ok(neonRow && carbonRow && hydrogenRow);
    assert.equal(carbonRow.classList.contains("active"), true);
    assert.match(carbonRow.innerHTML, /popover-check/);
    assert.doesNotMatch(carbonRow.innerHTML, /class="chevron"/);
    assert.equal(neonRow.classList.contains("active"), false);
    assert.match(neonRow.innerHTML, /class="chevron"/);

    // Hovering active model opens flyout aligned to row with High checked
    carbonRow.offsetTop = 64;
    carbonRow.onmouseenter?.();
    assert.equal(carbonRow.classList.contains("hovered"), true);
    assert.equal(flyout.classList.contains("open"), true);
    assert.equal(flyout.style.top, "60px");
    assert.equal(flyout.children.length, 3, "Gemini Carbon has 3 effort levels");
    assert.equal(flyout.children[2]?.classList.contains("active"), true);
    assert.match(flyout.children[2]?.innerHTML ?? "", /popover-check/);

    // Hovering Gemini Hydrogen switches flyout in place to 4 efforts with Medium checked
    hydrogenRow.offsetTop = 124;
    hydrogenRow.onmouseenter?.();
    assert.equal(carbonRow.classList.contains("hovered"), false);
    assert.equal(hydrogenRow.classList.contains("hovered"), true);
    assert.equal(flyout.style.top, "120px");
    assert.equal(flyout.children.length, 4, "Gemini Hydrogen has 4 effort levels");
    assert.equal(flyout.children[1]?.classList.contains("active"), true);
    assert.match(flyout.children[1]?.innerHTML ?? "", /Medium/);

    // Leaving popover closes flyout and clears hovered highlight
    modelPopover.onmouseleave?.();
    assert.equal(flyout.classList.contains("open"), false);
    assert.equal(hydrogenRow.classList.contains("hovered"), false);

    // Clicking an effort row commits model + effort and closes popover
    hydrogenRow.onmouseenter?.();
    flyout.children[3]?.onclick?.({ stopPropagation: () => {} });
    assert.equal(modelPopover.classList.contains("open"), false);
    const configCalls = harness.toolCalls("set_worker_config");
    assert.deepEqual(
      { ...configCalls.at(-1)?.params.arguments },
      {
        conversation_id: "conv-picker",
        worker_id: "w-1",
        model: "gemini-hydrogen",
        thought_level: "xhigh",
      },
    );

    // Re-open and test keyboard ArrowRight/ArrowLeft navigation between model rows and effort flyout
    for (const fn of modelPickerBtn.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    const kbRows = modelPopover.children[0]?.children.filter((c) =>
      c.innerHTML.includes("sparkle-icon"),
    ) as Array<{
      innerHTML: string;
      focus?: () => void;
      onkeydown?: (e: {
        key: string;
        preventDefault: () => void;
        stopPropagation: () => void;
      }) => void;
      onclick?: (e: { stopPropagation: () => void }) => void;
    }>;
    const kbFlyout = modelPopover.children.find((c) => c.className === "effort-flyout") as {
      classList: { contains: (n: string) => boolean };
      children: Array<{
        focus?: () => void;
        onkeydown?: (e: {
          key: string;
          preventDefault: () => void;
          stopPropagation: () => void;
        }) => void;
      }>;
    };
    assert.ok(kbRows[0] && kbFlyout);
    let focusedTarget = "";
    kbRows[0].focus = () => {
      focusedTarget = "model-0";
    };
    let rightPrevented = false;
    kbRows[0].onkeydown?.({
      key: "ArrowRight",
      preventDefault: () => {
        rightPrevented = true;
      },
      stopPropagation: () => {},
    });
    assert.equal(rightPrevented, true);
    assert.equal(kbFlyout.classList.contains("open"), true);
    assert.ok(kbFlyout.children[0]);
    let leftPrevented = false;
    kbFlyout.children[0].onkeydown?.({
      key: "ArrowLeft",
      preventDefault: () => {
        leftPrevented = true;
      },
      stopPropagation: () => {},
    });
    assert.equal(leftPrevented, true);
    assert.equal(focusedTarget, "model-0");

    // Re-open and click a model row directly -> commits model with its default effort
    kbRows[0].onclick?.({ stopPropagation: () => {} });
    assert.equal(modelPopover.classList.contains("open"), false);
    const latestConfigCall = harness.toolCalls("set_worker_config").at(-1);
    assert.deepEqual(
      { ...latestConfigCall?.params.arguments },
      {
        conversation_id: "conv-picker",
        worker_id: "w-1",
        model: "gemini-neon",
        thought_level: "medium",
      },
    );
  });

  it("disables Steer and Interrupt & Send buttons when the input box is empty and re-enables them on input", async () => {
    const harness = createSidebarHarness();
    await harness.answerInit();

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-composer",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "running",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-1",
          events: [],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

    const promptInput = harness.elementsById.get("promptInput") as {
      value: string;
      listeners: Map<string, Array<() => void>>;
    };
    const steerBtn = harness.elementsById.get("steerBtn") as { disabled: boolean };
    const interruptBtn = harness.elementsById.get("interruptBtn") as {
      disabled: boolean;
      listeners: Map<string, Array<() => void>>;
    };

    // Empty input disables both buttons even with an active running worker
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);

    // Whitespace-only input keeps both buttons disabled
    promptInput.value = "   \n\t  ";
    for (const fn of promptInput.listeners.get("input") ?? []) fn();
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);

    // Non-empty input enables both buttons
    promptInput.value = "Switch to plan B";
    for (const fn of promptInput.listeners.get("input") ?? []) fn();
    assert.equal(steerBtn.disabled, false);
    assert.equal(interruptBtn.disabled, false);

    // Clicking Interrupt & Send clears input and immediately disables both buttons again
    for (const fn of interruptBtn.listeners.get("click") ?? []) fn();
    assert.equal(promptInput.value, "");
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
  });
});
