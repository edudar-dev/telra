import { AGENT_CHOICES } from "../e2e/fixtures.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assembleSidebarHtml } from "../../src/sidebar-html.ts";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";

describe("sidebar permission modes", () => {
  it("renders all 4 CLI permission modes matching the app style without 'From settings'", async () => {
    const html = assembleSidebarHtml();
    assert.doesNotMatch(html, /From settings/);
    assert.match(html, /\.perm-opt\.selected\s*\{[^}]*background:\s*transparent/s);
    assert.match(html, /\.perm-opt\s*\{[^}]*border:\s*none/s);
    assert.match(html, /\.composer-actions\s*\{[^}]*position:\s*relative/s);
    assert.doesNotMatch(html, /\.config-bar\s*\{[^}]*position:\s*relative/s);
    assert.match(html, /\.perm-popover\s*\{[^}]*max-width:\s*100%/s);

    const harness = createSidebarHarness();
    await harness.answerInit({
      protocolVersion: "2026-01-26",
      hostCapabilities: {},
      hostContext: { theme: "dark" },
    });

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-perms",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              config_options: AGENT_CHOICES,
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

    const permPickerBtn = harness.elementsById.get("permPickerBtn") as {
      listeners: Map<string, Array<(...args: unknown[]) => void>>;
    };
    const permPopover = harness.elementsById.get("permPopover") as {
      classList: { contains: (c: string) => boolean };
      children: Array<{
        className: string;
        innerHTML: string;
        onclick?: (e: { stopPropagation: () => void }) => void;
      }>;
    };

    for (const fn of permPickerBtn.listeners.get("click") ?? []) {
      fn({ stopPropagation() {} });
    }
    assert.equal(permPopover.classList.contains("open"), true);
    assert.equal(permPopover.children.length, 4);

    const labels = permPopover.children.map((c) => {
      const m = c.innerHTML.match(/<span class="perm-opt-title">([^<]+)<\/span>/);
      return m?.[1];
    });
    assert.deepEqual(labels, ["Request Review", "Accept Edits", "Auto", "Turbo"]);

    // Auto (index 2) is selected with checkmark; no "From settings" badge anywhere
    assert.equal(permPopover.children[2]?.className, "perm-opt selected");
    assert.match(permPopover.children[2]?.innerHTML ?? "", /popover-check/);
    for (const row of permPopover.children) {
      assert.doesNotMatch(row.innerHTML, /From settings/);
    }

    // Selecting Turbo sends mode: "always-proceed" (not "accept-edits")
    permPopover.children[3]?.onclick?.({ stopPropagation() {} });
    assert.equal(permPopover.classList.contains("open"), false);
    const setCfgReq = harness.toolCalls("set_worker_config")[0];
    assert.equal(setCfgReq?.params.arguments.mode, "always-proceed");
  });

  it("keeps the previously applied mode selected and shows an error toast when the sidebar mode change is rejected", async () => {
    const harness = createSidebarHarness();
    await harness.answerInit({ hostContext: {} });

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-mode-reject",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              config_options: AGENT_CHOICES,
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

    const permPickerBtn = harness.elementsById.get("permPickerBtn") as {
      title: string;
      listeners: Map<string, Array<(...args: unknown[]) => void>>;
    };
    const permPopover = harness.elementsById.get("permPopover") as {
      children: Array<{
        className: string;
        onclick?: (e: { stopPropagation: () => void }) => void;
      }>;
    };
    const toast = harness.elementsById.get("toast") as { textContent: string };

    const openPermPopover = () => {
      permPopover.children.length = 0;
      for (const fn of permPickerBtn.listeners.get("click") ?? []) {
        fn({ stopPropagation() {} });
      }
    };

    // Initial applied mode is Auto
    assert.equal(permPickerBtn.title, "Local Permissions: Auto");
    openPermPopover();
    assert.equal(permPopover.children[2]?.className, "perm-opt selected");

    // Attempt to switch to Turbo (always-proceed) and reject it from the backend
    permPopover.children[3]?.onclick?.({ stopPropagation() {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const setCfgReq = harness.toolCalls("set_worker_config")[0];
    assert.ok(setCfgReq);
    assert.equal(setCfgReq.params.arguments.mode, "always-proceed");

    const errorText = JSON.stringify({
      error: { code: "MODE_SET_FAILED", message: 'Failed to set mode="always-proceed": rejected' },
    });
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: setCfgReq.id,
      result: {
        isError: true,
        content: [{ type: "text", text: errorText }],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(toast.textContent, errorText);
    assert.equal(permPickerBtn.title, "Local Permissions: Auto");
    openPermPopover();
    assert.equal(permPopover.children[2]?.className, "perm-opt selected");
    assert.notEqual(permPopover.children[3]?.className, "perm-opt selected");
  });
});
