import { expect, test } from "@playwright/test";
import {
  AUTH_EVENTS,
  FIXED_NOW_MS,
  type MockEvent,
  makePollPayload,
  THEME_PRESETS,
  WORKER_AUTH,
} from "./fixtures.ts";
import { mountSidebar } from "./host.ts";

test.describe("Telra sidebar polling and host requests", () => {
  for (const { initialize, message } of [
    { initialize: "pending", message: "Connecting…" },
    { initialize: "error", message: "Couldn't connect to Antigravity" },
  ] as const) {
    test(`hides the composer when initialization is ${initialize}`, async ({ page }) => {
      const harness = await mountSidebar(page, { initialize });
      await expect(harness.frame.locator("#stream .empty")).toContainText(message);
      await expect(harness.frame.locator("#composerWrap")).toBeHidden();
      await expect(harness.frame.locator("#promptInput")).toBeHidden();

      const aboutButton = harness.frame.locator("#aboutBtn");
      await page.keyboard.press("Tab");
      await expect(aboutButton).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(harness.frame.locator("#promptInput")).not.toBeFocused();
      harness.assertHealthy();
    });
  }

  test("applies host theme updates, clears stale variables, and handles null styles", async ({
    page,
  }) => {
    const harness = await mountSidebar(page, {
      hostContext: {
        ...THEME_PRESETS.tokyoNight,
        styles: {
          variables: { "--color-background-primary": "#16161e" },
          css: { fonts: "@font-face { font-family: 'TestFont'; src: local('Arial'); }" },
        },
      },
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });

    const docEl = harness.frame.locator("html");
    await expect(docEl).toHaveAttribute("data-theme", "dark");
    await expect(docEl).toHaveCSS("--color-background-primary", "#16161e");
    await expect(harness.frame.locator("#host-fonts")).toHaveCount(1);
    await expect(harness.frame.locator("#telra-web-fonts")).toHaveCount(0);

    await harness.sendNotification("ui/notifications/host-context-changed", {
      ...THEME_PRESETS.solarizedLight,
      styles: { variables: {} },
    });
    await expect(docEl).toHaveAttribute("data-theme", "light");
    await expect(docEl).toHaveCSS("--color-background-primary", "#fdf6e3");

    await harness.sendNotification("ui/notifications/host-context-changed", {
      styles: null,
    });
    await expect(harness.frame.locator("#host-fonts")).toHaveCount(0);
    await expect(harness.frame.locator("#telra-web-fonts")).toHaveCount(1);
    await expect(harness.frame.locator("#telra-web-fonts")).toHaveAttribute(
      "href",
      /Google\+Sans.*Google\+Sans\+Code/,
    );

    await harness.sendNotification("ui/notifications/host-context-changed", {
      ...THEME_PRESETS.strongDark,
      styles: { css: null },
    });
    await expect(docEl).toHaveAttribute("data-theme", "dark");
    await expect(docEl).toHaveAttribute("data-contrast", "strong");
    harness.assertHealthy();
  });

  test("forwards subagent @main inbox messages to ui/message once and acknowledges them", async ({
    page,
  }) => {
    const inbox = [
      {
        id: "msg-e2e-1",
        conversation_id: "conv-e2e-wake",
        sender: WORKER_AUTH.worker_id,
        sender_name: WORKER_AUTH.name,
        body: "All checks passed",
        ts: "2026-12-28T12:00:00.000Z",
      },
    ];
    const harness = await mountSidebar(page, {
      hostContext: { theme: "dark", conversationId: "conv-e2e-wake" },
      initialPoll: () =>
        makePollPayload({
          conversation_id: "conv-e2e-wake",
          workers: [WORKER_AUTH],
          active_worker_id: WORKER_AUTH.worker_id,
          events: AUTH_EVENTS,
          next_seq: 10,
          main_messages: [...inbox],
        }),
      onToolCall: (name, args) => {
        if (name === "ack_main_messages") {
          const ids = Array.isArray(args.message_ids) ? args.message_ids : [];
          for (let i = inbox.length - 1; i >= 0; i--) {
            if (ids.includes(inbox[i]?.id)) inbox.splice(i, 1);
          }
          return { structuredContent: { acked_ids: ids, remaining: inbox.length } };
        }
        return undefined;
      },
    });

    await expect.poll(async () => (await harness.getToolCalls("ack_main_messages")).length).toBe(1);

    const log = await harness.getLog();
    const uiMessages = log.filter((m) => m.method === "ui/message");
    expect(uiMessages).toHaveLength(1);
    expect(uiMessages[0]?.params).toEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: `[Message from ${WORKER_AUTH.name} (${WORKER_AUTH.worker_id})]\nAll checks passed`,
        },
      ],
    });
    const ackCalls = await harness.getToolCalls("ack_main_messages");
    expect(ackCalls[0]?.args).toEqual({
      conversation_id: "conv-e2e-wake",
      message_ids: ["msg-e2e-1"],
    });
    harness.assertHealthy();
  });

  test("surfaces stale polling warning, freezes live timer, and recovers on valid poll", async ({
    page,
  }) => {
    const events: MockEvent[] = [
      {
        seq: 1,
        ts: "2026-12-27T11:59:55.000Z",
        type: "tool_call",
        tool_call_id: "tc-poll-1",
        title: "run_checks",
        status: "in_progress",
      },
    ];
    let pollPhase: "active" | "failing" | "recovered" = "active";
    let failCount = 0;
    let resolveTwoFailures!: () => void;
    const twoFailuresDone = new Promise<void>((r) => {
      resolveTwoFailures = r;
    });
    let releaseThirdFailure!: () => void;
    const thirdFailureGate = new Promise<void>((r) => {
      releaseThirdFailure = r;
    });

    const harness = await mountSidebar(page, {
      initialPoll: () =>
        makePollPayload({
          workers: [{ ...WORKER_AUTH, status: "running", last_seq: 1 }],
          active_worker_id: WORKER_AUTH.worker_id,
          events,
          next_seq: 1,
        }),
      onToolCall: async (name) => {
        if (name !== "poll_events") return undefined;
        if (pollPhase !== "failing") return undefined;
        failCount += 1;
        if (failCount <= 2) {
          if (failCount === 2) resolveTwoFailures();
          return {
            isError: true,
            content: [{ type: "text", text: "Unknown tool: poll_events" }],
          };
        }
        await thirdFailureGate;
        throw new Error("RPC connection lost");
      },
    });

    const warningsBar = harness.frame.locator("#warningsBar");
    const activeDot = harness.frame.locator("#switcher .pill .dot").first();
    const timer = harness.frame.locator(".work-group > summary .live-timer").first();

    // Initially healthy and actively pulsing
    await expect(warningsBar).toBeHidden();
    await expect(timer).toContainText("Working for");
    await expect(timer).toHaveAttribute("data-live-start");
    await expect(activeDot).toHaveClass(/running/);
    await expect(activeDot).not.toHaveClass(/stale/);
    const initialAnim = await activeDot.evaluate((el) => getComputedStyle(el).animationName);
    expect(initialAnim).not.toBe("none");

    // First 2 failures stay below threshold; 3rd failure is gated until assertions finish
    pollPhase = "failing";
    await twoFailuresDone;
    await expect(warningsBar).toBeHidden();
    await expect(activeDot).not.toHaveClass(/stale/);

    // Release 3rd failure to trip threshold and pause active indicator + live timer
    releaseThirdFailure();
    await expect(warningsBar).toBeVisible();
    await expect(warningsBar).toContainText("Polling disconnected");
    await expect(warningsBar).toContainText("RPC connection lost");
    await expect(warningsBar).toContainText("Retrying automatically");
    await expect(activeDot).toHaveClass(/stale/);
    const staleAnim = await activeDot.evaluate((el) => getComputedStyle(el).animationName);
    expect(staleAnim).toBe("none");
    await expect(timer).toHaveClass(/stale/);
    await expect(timer).toContainText("(stale)");
    await expect(timer).not.toHaveAttribute("data-live-start");

    // Advancing wall-clock time and ticking intervals must not mutate the frozen timer
    const frozenText = await timer.textContent();
    await page.clock.setFixedTime(new Date(FIXED_NOW_MS + 5000));
    await page.clock.runFor(1500);
    await expect(timer).toHaveText(frozenText ?? "");

    // Recovery clears warning and applies latest idle status
    pollPhase = "recovered";
    harness.setPollHandler(
      makePollPayload({
        workers: [{ ...WORKER_AUTH, status: "idle", last_seq: 2 }],
        active_worker_id: WORKER_AUTH.worker_id,
        events: [
          ...events,
          {
            seq: 2,
            ts: "2026-12-27T11:59:59.000Z",
            type: "tool_call_update",
            tool_call_id: "tc-poll-1",
            title: "run_checks",
            status: "completed",
          },
        ],
        next_seq: 2,
      }),
    );
    await expect(warningsBar).toBeHidden();
    await expect(activeDot).toHaveClass(/idle/);
    await expect(activeDot).not.toHaveClass(/stale/);
    await expect(timer).toContainText("Worked for");
    await expect(timer).not.toHaveClass(/stale/);
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  test("reconnects on its own after backing off, and at once when the pane regains focus", async ({
    page,
  }) => {
    let failing = false;
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [{ ...WORKER_AUTH, status: "running", last_seq: 1 }],
        active_worker_id: WORKER_AUTH.worker_id,
      }),
      onToolCall: (name) => {
        if (name !== "poll_events" || !failing) return undefined;
        return { isError: true, content: [{ type: "text", text: "daemon restarting" }] };
      },
    });
    const warningsBar = harness.frame.locator("#warningsBar");

    failing = true;
    await expect(warningsBar).toContainText("Retrying automatically (attempt 1)");
    await expect(warningsBar).not.toContainText("Close and reopen");

    // Recovery needs no user action.
    failing = false;
    await expect(warningsBar).toBeHidden();

    // Fast-forward a dead binding through its backoff until the cap.
    failing = true;
    await expect(warningsBar).toContainText("(attempt 1)");
    for (const [index, delayMs] of [1000, 2000, 4000, 8000, 16000].entries()) {
      await page.clock.runFor(delayMs);
      await expect(warningsBar).toContainText(`(attempt ${index + 2})`);
    }
    await expect(warningsBar).toContainText(
      "Close and reopen the Telra side pane if this persists",
    );

    // The next timed retry is 30s away, so only the focus event can recover within the timeout.
    failing = false;
    await harness.frame.locator("html").evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(warningsBar).toBeHidden();
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  test("answers host requests and stops polling on teardown", async ({ page }) => {
    const harness = await mountSidebar(page);
    await page.evaluate(() => {
      const replies: unknown[] = [];
      Object.assign(window, { __replies: replies });
      window.addEventListener("message", (event) => {
        if (event.data?.method === undefined) replies.push(event.data);
      });
      window.__sendToSidebar({ jsonrpc: "2.0", method: "ui/notifications/unknown" });
      window.__sendToSidebar({ jsonrpc: "2.0", id: "u", method: "ui/unknown" });
      window.__sendToSidebar({ jsonrpc: "2.0", id: "t", method: "ui/resource-teardown" });
    });

    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __replies: unknown[] }).__replies))
      .toEqual([
        {
          jsonrpc: "2.0",
          id: "u",
          error: { code: -32601, message: "Method not found: ui/unknown" },
        },
        { jsonrpc: "2.0", id: "t", result: {} },
      ]);
    harness.assertHealthy();
  });
});
