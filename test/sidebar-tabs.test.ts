import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assembleSidebarHtml } from "../src/sidebar-html.ts";
import { createSidebarHarness } from "./helpers/sidebar-harness.ts";

describe("Sidebar tab close button", () => {
  it("removes trailing #closeWorkerBtn from sidebar markup", () => {
    const html = assembleSidebarHtml();
    assert.doesNotMatch(html, /id="closeWorkerBtn"/);
    assert.doesNotMatch(html, /closeActiveWorker/);
  });

  it("renders per-tab sibling close buttons and excludes closed workers", async () => {
    const harness = createSidebarHarness();
    const initMsg = harness.postedMessages[0] as { id: number };
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initMsg.id,
      result: {
        hostCapabilities: {},
        hostContext: { theme: "dark" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-tabs",
          workers: [
            {
              worker_id: "w-1",
              name: "alpha",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              cwd: "/w",
              last_seq: 1,
            },
            {
              worker_id: "w-2",
              name: "beta",
              status: "closed",
              model: "gemini-neon",
              thought_level: "low",
              mode: "auto",
              cwd: "/w",
              last_seq: 1,
            },
            {
              worker_id: "w-3",
              name: "gamma",
              status: "running",
              model: "gemini-neon",
              thought_level: "high",
              mode: "auto",
              cwd: "/w",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-2",
          events: [],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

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
    const initMsg = harness.postedMessages[0] as { id: number };
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initMsg.id,
      result: {
        hostCapabilities: {},
        hostContext: { theme: "dark" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-close",
          workers: [
            {
              worker_id: "w-1",
              name: "alpha",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              cwd: "/w",
              last_seq: 1,
            },
            {
              worker_id: "w-2",
              name: "beta",
              status: "idle",
              model: "gemini-neon",
              thought_level: "low",
              mode: "auto",
              cwd: "/w",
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
    const beforeLen = harness.postedMessages.length;
    const firstCloseBtn = switcher.children[0]?.children[1];
    assert.ok(firstCloseBtn?.onclick);
    firstCloseBtn.onclick({
      stopPropagation: () => {
        stopped = true;
      },
    });
    assert.equal(stopped, true);

    const closeReq = harness.postedMessages
      .slice(beforeLen)
      .find(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          (m as { method?: string; params?: { name?: string } }).method === "tools/call" &&
          (m as { params?: { name?: string } }).params?.name === "close_worker",
      ) as { id: number; params: { arguments: { worker_id: string } } } | undefined;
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

    const beforeSecondLen = harness.postedMessages.length;
    const secondCloseBtn = remainingTab.children[1];
    assert.ok(secondCloseBtn?.onclick);
    secondCloseBtn.onclick({ stopPropagation: () => {} });
    const closeReq2 = harness.postedMessages
      .slice(beforeSecondLen)
      .find(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          (m as { method?: string; params?: { name?: string } }).method === "tools/call" &&
          (m as { params?: { name?: string } }).params?.name === "close_worker",
      ) as { id: number; params: { arguments: { worker_id: string } } } | undefined;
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
    const initMsg = harness.postedMessages[0] as { id: number };
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initMsg.id,
      result: {
        hostCapabilities: {},
        hostContext: { theme: "dark" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-inactive-close",
          workers: [
            {
              worker_id: "w-1",
              name: "alpha",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              cwd: "/w",
              last_seq: 1,
            },
            {
              worker_id: "w-2",
              name: "beta",
              status: "idle",
              model: "gemini-neon",
              thought_level: "low",
              mode: "auto",
              cwd: "/w",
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

    const beforeLen = harness.postedMessages.length;
    const secondCloseBtn = switcher.children[1]?.children[1];
    assert.ok(secondCloseBtn?.onclick);
    let stopped = false;
    secondCloseBtn.onclick({
      stopPropagation: () => {
        stopped = true;
      },
    });
    assert.equal(stopped, true);

    const closeReq = harness.postedMessages
      .slice(beforeLen)
      .find(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          (m as { method?: string; params?: { name?: string } }).method === "tools/call" &&
          (m as { params?: { name?: string } }).params?.name === "close_worker",
      ) as { id: number; params: { arguments: { worker_id: string } } } | undefined;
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
    const initMsg = harness.postedMessages[0] as { id: number };
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initMsg.id,
      result: {
        hostCapabilities: {},
        hostContext: { theme: "dark" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const initialPoll = harness.postedMessages.find(
      (m) =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string; params?: { name?: string } }).method === "tools/call" &&
        (m as { params?: { name?: string } }).params?.name === "poll_events",
    ) as { id: number } | undefined;
    if (initialPoll) {
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: initialPoll.id,
        result: { structuredContent: { workers: [], events: [], pending_permissions: [] } },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const beforeLen = harness.postedMessages.length;
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-closed-poll",
          workers: [
            {
              worker_id: "w-closed",
              name: "old",
              status: "closed",
              model: "gemini-neon",
              thought_level: "low",
              mode: "auto",
              cwd: "/w",
              last_seq: 99,
            },
            {
              worker_id: "w-open",
              name: "live",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              cwd: "/w",
              last_seq: 1,
            },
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

    const pollReq = harness.postedMessages
      .slice(beforeLen)
      .find(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          (m as { method?: string; params?: { name?: string } }).method === "tools/call" &&
          (m as { params?: { name?: string } }).params?.name === "poll_events",
      ) as { params: { arguments: { worker_id?: string; since_seq?: number } } } | undefined;
    assert.ok(pollReq, "expected immediate poll_events for fallback open worker");
    assert.equal(pollReq.params.arguments.worker_id, "w-open");
    assert.equal(pollReq.params.arguments.since_seq, 0);
  });

  it("removes footer status bar and shows consistent connection error copy", async () => {
    const html = assembleSidebarHtml();
    assert.doesNotMatch(html, /id="footerStatus"/);
    assert.doesNotMatch(html, /class="footer"/);

    const harness = createSidebarHarness();
    const initMsg = harness.postedMessages[0] as { id: number };
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initMsg.id,
      error: { code: -32000, message: "bridge timeout" },
    });
    await harness.flush();

    const warningsBar = harness.elementsById.get("warningsBar") as {
      style: { display?: string };
      className: string;
      textContent: string;
    };
    const stream = harness.elementsById.get("stream") as {
      children: Array<{
        className: string;
        getAttribute: (k: string) => string | null;
        children: Array<{ className: string; textContent: string }>;
      }>;
    };
    assert.equal(warningsBar.style.display, "block");
    assert.ok(warningsBar.className.includes("error"));
    assert.equal(warningsBar.textContent, "Couldn't connect to Antigravity: bridge timeout");
    const topbar = harness.elementsById.get("topbar") as { style: { display?: string } };
    assert.equal(topbar.style.display, "");

    assert.equal(stream.children.length, 1);
    const errorBox = stream.children[0];
    assert.ok(errorBox);
    assert.equal(errorBox.className, "empty empty-error");
    assert.equal(errorBox.getAttribute("role"), "alert");
    assert.equal(errorBox.children[0]?.textContent, "Couldn't connect to Antigravity");
    assert.match(
      errorBox.children[1]?.textContent ?? "",
      /closing and reopening the Telra side pane.*restart Antigravity/i,
    );
    assert.doesNotMatch(errorBox.children[0]?.textContent ?? "", /\bhost\b/i);
    assert.doesNotMatch(errorBox.children[1]?.textContent ?? "", /\bhost\b/i);
    assert.doesNotMatch(warningsBar.textContent, /\bInit failed:/i);
  });

  it("distinguishes local initialization errors from connection failures", async () => {
    const harness = createSidebarHarness({
      transformScript: (src) =>
        src.replace(
          "const initParams = {",
          'throw new Error("local init boom");\n    const initParams = {',
        ),
    });
    await harness.flush();

    assert.equal(harness.postedMessages.length, 0);

    const warningsBar = harness.elementsById.get("warningsBar") as {
      style: { display?: string };
      className: string;
      textContent: string;
    };
    const stream = harness.elementsById.get("stream") as {
      children: Array<{
        className: string;
        getAttribute: (k: string) => string | null;
        children: Array<{ className: string; textContent: string }>;
      }>;
    };
    assert.equal(warningsBar.style.display, "block");
    assert.ok(warningsBar.className.includes("error"));
    assert.equal(warningsBar.textContent, "Telra couldn't start: local init boom");
    const topbar = harness.elementsById.get("topbar") as { style: { display?: string } };
    assert.equal(topbar.style.display, "");

    assert.equal(stream.children.length, 1);
    const errorBox = stream.children[0];
    assert.ok(errorBox);
    assert.equal(errorBox.className, "empty empty-error");
    assert.equal(errorBox.getAttribute("role"), "alert");
    assert.equal(errorBox.children[0]?.textContent, "Telra couldn't start");
    assert.match(
      errorBox.children[1]?.textContent ?? "",
      /closing and reopening the Telra side pane.*restart Antigravity/i,
    );
    assert.doesNotMatch(errorBox.children[0]?.textContent ?? "", /connect|\bhost\b/i);
    assert.doesNotMatch(errorBox.children[1]?.textContent ?? "", /\bhost\b/i);
  });

  it("treats post-RPC local setup exceptions as local init errors", async () => {
    const harness = createSidebarHarness({
      transformScript: (src) =>
        src.replace(
          "applyHostContext((init && init.hostContext) || {});",
          'throw new Error("theme setup boom");',
        ),
    });
    const initMsg = harness.postedMessages[0] as { id: number };
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initMsg.id,
      result: { hostCapabilities: {}, hostContext: { theme: "dark" } },
    });
    await harness.flush();

    const warningsBar = harness.elementsById.get("warningsBar") as {
      style: { display?: string };
      className: string;
      textContent: string;
    };
    const stream = harness.elementsById.get("stream") as {
      children: Array<{
        className: string;
        getAttribute: (k: string) => string | null;
        children: Array<{ className: string; textContent: string }>;
      }>;
    };
    assert.equal(warningsBar.style.display, "block");
    assert.ok(warningsBar.className.includes("error"));
    assert.equal(warningsBar.textContent, "Telra couldn't start: theme setup boom");
    assert.equal(stream.children[0]?.children[0]?.textContent, "Telra couldn't start");
  });
});

describe("polling error handling and stale status", () => {
  const findLatestPoll = (
    postedMessages: Array<{ id?: number; method?: string; params?: Record<string, unknown> }>,
  ) => {
    for (let i = postedMessages.length - 1; i >= 0; i -= 1) {
      const m = postedMessages[i];
      if (
        m?.method === "tools/call" &&
        (m.params as { name?: string } | undefined)?.name === "poll_events"
      ) {
        return m as { id: number; method: string; params: Record<string, unknown> };
      }
    }
    return undefined;
  };

  it("surfaces stale warning and pauses live timers after repeated RPC rejections, then recovers", async () => {
    const harness = createSidebarHarness({ autoInit: true, conversationId: "conv-stale" });
    await harness.flush();

    const firstPoll = findLatestPoll(harness.postedMessages);
    assert.ok(firstPoll?.id);

    const startIso = new Date(Date.now() - 5000).toISOString();
    harness.respond(firstPoll.id, {
      structuredContent: {
        conversation_id: "conv-stale",
        workers: [
          {
            worker_id: "w-1",
            name: "reviewer",
            status: "running",
            model: "gemini-neon",
            thought_level: "medium",
            mode: "auto",
            cwd: "/w",
            last_seq: 1,
          },
        ],
        active_worker_id: "w-1",
        events: [
          {
            seq: 1,
            ts: startIso,
            type: "tool_call",
            tool_call_id: "tc-1",
            title: "run_tests",
            status: "in_progress",
          },
        ],
        pending_permissions: [],
        next_seq: 1,
      },
    });
    await harness.flush();

    const warningsBar = harness.getEl("warningsBar") as {
      style: { display?: string };
      className: string;
      textContent: string;
      getAttribute: (k: string) => string | null;
    };
    const switcher = harness.getEl("switcher") as {
      children: Array<{
        children: Array<{
          innerHTML: string;
          title: string;
          getAttribute: (k: string) => string | null;
        }>;
      }>;
    };
    const stream = harness.getEl("stream") as {
      children: Array<{
        children: Array<{
          children: Array<{ innerHTML: string }>;
        }>;
      }>;
    };

    // Initially healthy and live
    assert.equal(warningsBar.style.display, "none");
    const getSummaryHtml = () => stream.children[0]?.children[0]?.children[0]?.innerHTML ?? "";
    const getToolHtml = () =>
      (stream.children[0]?.children[0]?.children[1] as { children?: Array<{ innerHTML: string }> })
        ?.children?.[0]?.innerHTML ?? "";
    assert.match(getSummaryHtml(), /data-live-start=/);
    assert.match(getSummaryHtml(), /Working for /);
    assert.match(getToolHtml(), /data-live-start=/);

    // Failures 1 & 2 stay quiet (below threshold of 3)
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      harness.runPollTimer();
      await harness.flush();
      const poll = findLatestPoll(harness.postedMessages);
      assert.ok(poll?.id);
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: poll.id,
        error: { code: -32000, message: `RPC failed ${attempt}` },
      });
      await harness.flush();
      assert.equal(warningsBar.style.display, "none");
      assert.doesNotMatch(switcher.children[0]?.children[0]?.innerHTML ?? "", /\bstale\b/);
    }

    // Failure 3 trips threshold: warning shown, dot marked stale, timers paused
    harness.runPollTimer();
    await harness.flush();
    const fail3 = findLatestPoll(harness.postedMessages);
    assert.ok(fail3?.id);
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: fail3.id,
      error: { code: -32000, message: "RPC timeout: poll_events" },
    });
    await harness.flush();

    assert.equal(warningsBar.style.display, "block");
    assert.ok(!warningsBar.className.includes("error"));
    assert.equal(warningsBar.getAttribute("role"), "status");
    assert.match(warningsBar.textContent, /Polling disconnected/);
    assert.match(warningsBar.textContent, /RPC timeout: poll_events/);
    assert.match(warningsBar.textContent, /Close and reopen the Telra side pane to reconnect/);
    assert.doesNotMatch(warningsBar.textContent, /reload/i);

    const tabBtn = switcher.children[0]?.children[0];
    assert.match(tabBtn?.innerHTML ?? "", /class="dot running stale"/);
    assert.match(tabBtn?.title ?? "", /\(stale\)/);
    assert.match(tabBtn?.getAttribute("aria-label") ?? "", /\(stale\)/);

    const staleSummary = getSummaryHtml();
    assert.match(staleSummary, /class="live-timer stale"/);
    assert.match(staleSummary, /\(stale\)/);
    assert.doesNotMatch(staleSummary, /data-live-start=/);

    const staleTool = getToolHtml();
    assert.match(staleTool, /class="tool-timer stale"/);
    assert.doesNotMatch(staleTool, /data-live-start=/);

    // Recovery clears warning, removes stale markers, and applies idle status
    harness.runPollTimer();
    await harness.flush();
    const recoveryPoll = findLatestPoll(harness.postedMessages);
    assert.ok(recoveryPoll?.id);
    harness.respond(recoveryPoll.id, {
      structuredContent: {
        conversation_id: "conv-stale",
        workers: [
          {
            worker_id: "w-1",
            name: "reviewer",
            status: "idle",
            model: "gemini-neon",
            thought_level: "medium",
            mode: "auto",
            cwd: "/w",
            last_seq: 2,
          },
        ],
        active_worker_id: "w-1",
        events: [
          {
            seq: 2,
            ts: new Date(Date.now()).toISOString(),
            type: "tool_call_update",
            tool_call_id: "tc-1",
            title: "run_tests",
            status: "completed",
          },
        ],
        pending_permissions: [],
        next_seq: 2,
      },
    });
    await harness.flush();

    assert.equal(warningsBar.style.display, "none");
    assert.equal(warningsBar.getAttribute("role"), null);
    assert.match(switcher.children[0]?.children[0]?.innerHTML ?? "", /class="dot idle"/);
    assert.doesNotMatch(switcher.children[0]?.children[0]?.title ?? "", /\(stale\)/);
    assert.match(getSummaryHtml(), /Worked for /);
    assert.doesNotMatch(getSummaryHtml(), /\bstale\b/);
  });

  it("treats isError and missing/invalid structuredContent responses as poll failures and resets counter on success", async () => {
    const harness = createSidebarHarness({ autoInit: true, conversationId: "conv-err-res" });
    await harness.flush();

    const warningsBar = harness.getEl("warningsBar") as {
      style: { display?: string };
      textContent: string;
    };

    const replyPoll = async (result: unknown) => {
      const poll = findLatestPoll(harness.postedMessages);
      assert.ok(poll?.id);
      harness.respond(poll.id, result);
      await harness.flush();
    };

    // 1. isError with structuredContent still counts as failure
    await replyPoll({
      isError: true,
      content: [{ type: "text", text: "Unknown tool: poll_events" }],
      structuredContent: { conversation_id: "conv-err-res", workers: [] },
    });
    assert.equal(warningsBar.style.display, "none");

    // 2. Missing structuredContent counts as failure
    harness.runPollTimer();
    await harness.flush();
    await replyPoll({});
    assert.equal(warningsBar.style.display, "none");

    // 3. Valid poll resets the failure counter
    harness.runPollTimer();
    await harness.flush();
    await replyPoll({
      structuredContent: { conversation_id: "conv-err-res", workers: [] },
    });
    assert.equal(warningsBar.style.display, "none");

    // 4. Three consecutive malformed/error responses trigger warning with truncated text
    const longErr = `MCP error:\n  ${"x".repeat(160)}`;
    harness.runPollTimer();
    await harness.flush();
    await replyPoll({ structuredContent: [] });
    assert.equal(warningsBar.style.display, "none");

    harness.runPollTimer();
    await harness.flush();
    await replyPoll({});
    assert.equal(warningsBar.style.display, "none");

    harness.runPollTimer();
    await harness.flush();
    await replyPoll({
      isError: true,
      content: [{ type: "text", text: longErr }],
    });
    assert.equal(warningsBar.style.display, "block");
    assert.match(warningsBar.textContent, /Polling disconnected/);
    assert.match(
      warningsBar.textContent,
      /MCP error: x+…\)\. Close and reopen the Telra side pane/,
    );
    assert.ok(warningsBar.textContent.length < 220);
  });

  it("ignores in-flight poll failure from a previous conversation scope", async () => {
    const harness = createSidebarHarness({ autoInit: true, conversationId: "conv-old" });
    await harness.flush();

    const warningsBar = harness.getEl("warningsBar") as { style: { display?: string } };

    // Fail two polls in conv-old so pollFailureCount reaches POLL_ERROR_THRESHOLD - 1 (2)
    for (let i = 0; i < 2; i += 1) {
      const poll = findLatestPoll(harness.postedMessages);
      assert.ok(poll?.id);
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: poll.id,
        error: { code: -32000, message: `old scope error ${i + 1}` },
      });
      await harness.flush();
      assert.equal(warningsBar.style.display, "none");
      harness.runPollTimer();
      await harness.flush();
    }

    // Leave the 3rd poll in conv-old in flight, then switch host scope to conv-new
    const thirdOldPoll = findLatestPoll(harness.postedMessages);
    assert.ok(thirdOldPoll?.id);

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: { conversationId: "conv-new" },
    });
    await harness.flush();

    // Rejecting the 3rd old-scope poll must not trip the stale threshold in conv-new
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: thirdOldPoll.id,
      error: { code: -32000, message: "old scope error 3" },
    });
    await harness.flush();

    assert.equal(warningsBar.style.display, "none");
  });
});
