import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assembleSidebarHtml } from "../../src/sidebar-html.ts";
import { createSidebarHarness, pollWorker } from "../helpers/sidebar-harness.ts";

describe("sidebar connection errors", () => {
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

    const warningsText = harness.elementsById.get("warningsText") as { textContent: string };
    const warningsBar = harness.elementsById.get("warningsBar") as {
      style: { display?: string };
      className: string;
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
    assert.equal(warningsText.textContent, "Couldn't connect to Antigravity: bridge timeout");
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
    assert.doesNotMatch(warningsText.textContent, /\bInit failed:/i);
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

    const warningsText = harness.elementsById.get("warningsText") as { textContent: string };
    const warningsBar = harness.elementsById.get("warningsBar") as {
      style: { display?: string };
      className: string;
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
    assert.equal(warningsText.textContent, "Telra couldn't start: local init boom");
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
    await harness.answerInit({ hostCapabilities: {}, hostContext: { theme: "dark" } });

    const warningsText = harness.elementsById.get("warningsText") as { textContent: string };
    const warningsBar = harness.elementsById.get("warningsBar") as {
      style: { display?: string };
      className: string;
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
    assert.equal(warningsText.textContent, "Telra couldn't start: theme setup boom");
    assert.equal(stream.children[0]?.children[0]?.textContent, "Telra couldn't start");
  });
});

describe("polling error handling and stale status", () => {
  it("surfaces stale warning and pauses live timers after repeated RPC rejections, then recovers", async () => {
    const harness = createSidebarHarness({ autoInit: true, conversationId: "conv-stale" });
    await harness.flush();

    const firstPoll = harness.toolCalls("poll_events").at(-1);
    assert.ok(firstPoll?.id);

    const startIso = new Date(Date.now() - 5000).toISOString();
    harness.respond(firstPoll.id, {
      structuredContent: {
        conversation_id: "conv-stale",
        workers: [pollWorker("w-1", "reviewer", { status: "running", cwd: "/w" })],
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

    const warningsText = harness.getEl("warningsText") as { textContent: string };
    const warningsBar = harness.getEl("warningsBar") as {
      style: { display?: string };
      className: string;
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
        children: Array<{ innerHTML: string }>;
      }>;
    };

    // Initially healthy and live
    assert.equal(warningsBar.style.display, "none");
    const getSummaryHtml = () => stream.children[0]?.children[0]?.innerHTML ?? "";
    const getToolHtml = () =>
      (stream.children[0]?.children[1] as { children?: Array<{ innerHTML: string }> })
        ?.children?.[0]?.innerHTML ?? "";
    assert.match(getSummaryHtml(), /data-live-start=/);
    assert.match(getSummaryHtml(), /Working for /);
    assert.match(getToolHtml(), /data-live-start=/);

    // Failures 1 & 2 stay quiet (below threshold of 3)
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      harness.runPollTimer();
      await harness.flush();
      const poll = harness.toolCalls("poll_events").at(-1);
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
    const fail3 = harness.toolCalls("poll_events").at(-1);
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
    assert.match(warningsText.textContent, /Polling disconnected/);
    assert.match(warningsText.textContent, /RPC timeout: poll_events/);
    assert.match(warningsText.textContent, /Retrying automatically/);
    assert.doesNotMatch(warningsText.textContent, /reload/i);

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
    const recoveryPoll = harness.toolCalls("poll_events").at(-1);
    assert.ok(recoveryPoll?.id);
    harness.respond(recoveryPoll.id, {
      structuredContent: {
        conversation_id: "conv-stale",
        workers: [pollWorker("w-1", "reviewer", { cwd: "/w", last_seq: 2 })],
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

    const warningsText = harness.getEl("warningsText") as { textContent: string };
    const warningsBar = harness.getEl("warningsBar") as {
      style: { display?: string };
    };

    const replyPoll = async (result: unknown) => {
      const poll = harness.toolCalls("poll_events").at(-1);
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
    assert.match(warningsText.textContent, /Polling disconnected/);
    assert.match(warningsText.textContent, /MCP error: x+…\)\. Retrying automatically/);
    assert.ok(warningsText.textContent.length < 220);
  });

  it("ignores in-flight poll failure from a previous conversation scope", async () => {
    const harness = createSidebarHarness({ autoInit: true, conversationId: "conv-old" });
    await harness.flush();

    const warningsBar = harness.getEl("warningsBar") as { style: { display?: string } };

    // Fail two polls in conv-old so pollFailureCount reaches POLL_ERROR_THRESHOLD - 1 (2)
    for (let i = 0; i < 2; i += 1) {
      const poll = harness.toolCalls("poll_events").at(-1);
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
    const thirdOldPoll = harness.toolCalls("poll_events").at(-1);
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
