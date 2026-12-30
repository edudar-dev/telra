import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assembleSidebarHtml } from "../../src/sidebar-html.ts";
import { createSidebarHarness, pollPayload, pollWorker } from "../helpers/sidebar-harness.ts";

describe("Sidebar tab close button", () => {
  it("removes trailing #closeWorkerBtn from sidebar markup", () => {
    const html = assembleSidebarHtml();
    assert.doesNotMatch(html, /id="closeWorkerBtn"/);
    assert.doesNotMatch(html, /closeActiveWorker/);
  });

  it("renders per-tab sibling close buttons and excludes closed workers", async () => {
    const harness = createSidebarHarness();
    await harness.answerInit({
      hostCapabilities: {},
      hostContext: { theme: "dark" },
    });

    harness.sendToolResult(
      pollPayload("conv-tabs", {
        workers: [
          pollWorker("w-1", "alpha", { cwd: "/w" }),
          pollWorker("w-2", "beta", { status: "closed", thought_level: "low", cwd: "/w" }),
          pollWorker("w-3", "gamma", { status: "running", thought_level: "high", cwd: "/w" }),
        ],
        active_worker_id: "w-2",
        next_seq: 1,
      }),
    );

    const switcher = harness.elementsById.get("switcher") as {
      children: Array<{
        tagName: string;
        className: string;
        dataset: Record<string, string>;
        children: Array<{
          tagName: string;
          className: string;
          textContent: string;
          getAttribute: (k: string) => string | null;
          onclick?: (e: { stopPropagation: () => void }) => void;
        }>;
      }>;
    };

    assert.equal(switcher.children.length, 2);
    assert.deepEqual(
      switcher.children.map((tab) => tab.dataset.workerId),
      ["w-1", "w-3"],
    );
    const [firstTab, secondTab] = switcher.children;
    assert.ok(firstTab && secondTab);
    assert.equal(firstTab.tagName, "DIV");
    assert.ok(firstTab.className.includes("active"));
    assert.equal(firstTab.children[0]?.className, "pill-select");
    assert.equal(firstTab.children[0]?.getAttribute("aria-current"), "true");
    assert.equal(firstTab.children[0]?.getAttribute("aria-label"), "alpha · idle · seq 1");
    assert.equal(secondTab.children[0]?.getAttribute("aria-current"), null);
    assert.equal(secondTab.children[0]?.getAttribute("aria-label"), "gamma · running · seq 1");
    assert.equal(firstTab.children[1]?.className, "pill-close");
    assert.equal(firstTab.children[1]?.getAttribute("aria-label"), "Close alpha");
    assert.equal(secondTab.children[1]?.getAttribute("aria-label"), "Close gamma");
  });

  it("closes the clicked worker, stops propagation, and falls back when active is closed", async () => {
    const harness = createSidebarHarness();
    await harness.answerInit({
      hostCapabilities: {},
      hostContext: { theme: "dark" },
    });

    harness.sendToolResult(
      pollPayload("conv-close", {
        workers: [
          pollWorker("w-1", "alpha", { cwd: "/w" }),
          pollWorker("w-2", "beta", { thought_level: "low", cwd: "/w" }),
        ],
        active_worker_id: "w-1",
        next_seq: 1,
      }),
    );

    const switcher = harness.elementsById.get("switcher") as {
      children: Array<{
        className: string;
        dataset: Record<string, string>;
        children: Array<{
          className: string;
          onclick?: (e: { stopPropagation: () => void }) => void;
        }>;
      }>;
    };

    let stopped = false;
    const firstCloseBtn = switcher.children[0]?.children[1];
    assert.ok(firstCloseBtn?.onclick);
    firstCloseBtn.onclick({
      stopPropagation: () => {
        stopped = true;
      },
    });
    assert.equal(stopped, true);

    const closeReq = harness.toolCalls("close_worker")[0];
    assert.ok(closeReq, "expected close_worker RPC call");
    assert.equal(closeReq.params.arguments.worker_id, "w-1");

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: closeReq.id,
      result: { structuredContent: { worker_id: "w-1", status: "closed" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(switcher.children.length, 1);
    const remainingTab = switcher.children[0];
    assert.ok(remainingTab);
    assert.equal(remainingTab.dataset.workerId, "w-2");
    assert.ok(remainingTab.className.includes("active"));

    const secondCloseBtn = remainingTab.children[1];
    assert.ok(secondCloseBtn?.onclick);
    secondCloseBtn.onclick({ stopPropagation: () => {} });
    const closeReq2 = harness.toolCalls("close_worker")[1];
    assert.ok(closeReq2, "expected second close_worker RPC call");
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: closeReq2.id,
      result: { structuredContent: { worker_id: "w-2", status: "closed" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(switcher.children.length, 0);
    const topbar = harness.elementsById.get("topbar") as { style: { display: string } };
    // Host-scoped, so no switch button either: the emptied bar goes away.
    assert.equal(topbar.style.display, "none");
  });

  it("closes a non-active worker tab without switching active selection", async () => {
    const harness = createSidebarHarness();
    await harness.answerInit({
      hostCapabilities: {},
      hostContext: { theme: "dark" },
    });

    harness.sendToolResult(
      pollPayload("conv-inactive-close", {
        workers: [
          pollWorker("w-1", "alpha", { cwd: "/w" }),
          pollWorker("w-2", "beta", { thought_level: "low", cwd: "/w" }),
        ],
        active_worker_id: "w-1",
        next_seq: 1,
      }),
    );

    const switcher = harness.elementsById.get("switcher") as {
      children: Array<{
        className: string;
        dataset: Record<string, string>;
        children: Array<{
          className: string;
          getAttribute: (k: string) => string | null;
          onclick?: (e: { stopPropagation: () => void }) => void;
        }>;
      }>;
    };

    const secondCloseBtn = switcher.children[1]?.children[1];
    assert.ok(secondCloseBtn?.onclick);
    let stopped = false;
    secondCloseBtn.onclick({
      stopPropagation: () => {
        stopped = true;
      },
    });
    assert.equal(stopped, true);

    const closeReq = harness.toolCalls("close_worker")[0];
    assert.ok(closeReq, "expected close_worker RPC call");
    assert.equal(closeReq.params.arguments.worker_id, "w-2");

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: closeReq.id,
      result: { structuredContent: { worker_id: "w-2", status: "closed" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(switcher.children.length, 1);
    assert.equal(switcher.children[0]?.dataset.workerId, "w-1");
    assert.ok(switcher.children[0]?.className.includes("active"));
    assert.equal(switcher.children[0]?.children[0]?.getAttribute("aria-current"), "true");
  });

  it("ignores events and next_seq when poll returns a closed active_worker_id", async () => {
    const harness = createSidebarHarness();
    await harness.answerInit({
      hostCapabilities: {},
      hostContext: { theme: "dark" },
    });

    const initialPoll = harness.toolCalls("poll_events")[0];
    if (initialPoll) {
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: initialPoll.id,
        result: { structuredContent: { workers: [], events: [], pending_permissions: [] } },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const pollsBefore = harness.toolCalls("poll_events").length;
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-closed-poll",
          workers: [
            pollWorker("w-closed", "old", {
              status: "closed",
              thought_level: "low",
              cwd: "/w",
              last_seq: 99,
            }),
            pollWorker("w-open", "live", { cwd: "/w" }),
          ],
          active_worker_id: "w-closed",
          events: [{ seq: 99, type: "assistant_chunk", text: "STALE_CLOSED_TEXT" }],
          pending_permissions: [
            { request_id: "p-1", tool_call_id: "t-1", title: "Stale perm", options: [], ts: "" },
          ],
          next_seq: 99,
        },
      },
    });

    const stream = harness.elementsById.get("stream") as {
      children: Array<{ innerHTML?: string; textContent?: string }>;
    };
    const serialized = JSON.stringify(stream.children);
    assert.ok(!serialized.includes("STALE_CLOSED_TEXT"));
    assert.ok(!serialized.includes("Stale perm"));

    const pollReq = harness.toolCalls("poll_events")[pollsBefore];
    assert.ok(pollReq, "expected immediate poll_events for fallback open worker");
    assert.equal(pollReq.params.arguments.worker_id, "w-open");
    assert.equal(pollReq.params.arguments.since_seq, 0);
  });
});
