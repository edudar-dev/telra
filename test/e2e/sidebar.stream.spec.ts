import { expect, type Page, test } from "@playwright/test";
import {
  AUTH_EVENTS,
  ERROR_EVENTS,
  FIXED_NOW_MS,
  type MockEvent,
  MULTI_CONVERSATIONS,
  makePollPayload,
  PENDING_PERMISSIONS,
  WORKER_AUTH,
  WORKER_ERR,
  WORKER_UI,
} from "./fixtures.ts";
import { mountSidebar, type SidebarHarness } from "./host.ts";

const TS = "2026-12-27T11:59:00.000Z";
const THOUGHT = "Inspecting refresh-token locking across concurrent 401 retries.";

async function mountWorking(page: Page, events: MockEvent[] = AUTH_EVENTS.slice(0, 4)) {
  const payload = (next: MockEvent[]) =>
    makePollPayload({
      workers: [{ ...WORKER_AUTH, status: "needs_permission" }],
      active_worker_id: WORKER_AUTH.worker_id,
      events: next,
      pending_permissions: PENDING_PERMISSIONS,
      next_seq: next.length,
    });
  const harness = await mountSidebar(page, { initialPoll: payload(events) });
  const deliver = async (...more: MockEvent[]) => {
    events = [...events, ...more];
    harness.setPollHandler(payload(events));
    await harness.sendNotification("ui/notifications/tool-result", {
      structuredContent: payload(events),
    });
  };
  return { harness, deliver };
}

function toolUpdate(seq: number, title: string): MockEvent {
  return {
    seq,
    ts: TS,
    type: "tool_call",
    tool_call_id: `tc-${seq}`,
    title,
    status: "completed",
  };
}

async function openThought(harness: SidebarHarness) {
  await harness.frame.locator(".work-group > summary").first().click();
  const thought = harness.frame.locator("details.thought").first();
  await thought.locator("summary").click();
  await expect(thought).toHaveAttribute("open", "");
  return thought;
}

test.describe("Telra sidebar stream updates", () => {
  test("keeps an opened thought open while events arrive", async ({ page }) => {
    const { harness, deliver } = await mountWorking(page);
    const thought = await openThought(harness);

    await deliver(toolUpdate(5, "read src/auth/session.ts"));

    await expect(harness.frame.locator(".tool-title").last()).toHaveText(
      "read src/auth/session.ts",
    );
    await expect(thought).toHaveAttribute("open", "");
    harness.assertHealthy();
  });

  for (const name of ["Submit", "Skip"]) {
    test(`keeps focus on the permission ${name} button`, async ({ page }) => {
      const { harness, deliver } = await mountWorking(page);
      const button = harness.frame.getByRole("button", { name });
      await button.focus();

      await deliver(toolUpdate(5, "read src/auth/session.ts"));

      await expect(harness.frame.locator(".tool-title")).toHaveCount(2);
      await expect(button).toBeFocused();
      harness.assertHealthy();
    });
  }

  test("keeps focus and the choice on a permission option", async ({ page }) => {
    const { harness, deliver } = await mountWorking(page);
    const deny = harness.frame.getByRole("radio").last();
    await harness.frame.getByRole("radio", { name: /allow this time/ }).focus();
    await page.keyboard.press("ArrowDown");
    await expect(deny).toBeFocused();

    await deliver(toolUpdate(5, "read src/auth/session.ts"));

    await expect(harness.frame.locator(".tool-title")).toHaveCount(2);
    await expect(deny).toBeFocused();
    await expect(deny).toHaveAttribute("aria-checked", "true");
    harness.assertHealthy();
  });

  test("keeps focus on an opened row", async ({ page }) => {
    const { harness, deliver } = await mountWorking(page);
    await openThought(harness);
    const summary = harness.frame.locator("details.tool > summary").first();
    await summary.click();
    await expect(summary).toBeFocused();

    await deliver(toolUpdate(5, "read src/auth/session.ts"));

    await expect(harness.frame.locator(".tool-title")).toHaveCount(2);
    await expect(summary).toBeFocused();
    await expect(harness.frame.locator("details.tool").first()).toHaveAttribute("open", "");
    harness.assertHealthy();
  });

  test("keeps selected text while a message is still streaming", async ({ page }) => {
    const chunk = (seq: number, text: string): MockEvent => ({
      seq,
      ts: TS,
      type: "assistant_chunk",
      text,
    });
    const { harness, deliver } = await mountWorking(page, [chunk(1, "First paragraph.\n\nSecond")]);
    const first = harness.frame.locator(".msg-assistant p").first();
    await first.selectText();
    const selected = () => first.evaluate(() => String(document.getSelection()));
    expect(await selected()).toBe("First paragraph.");

    await deliver(chunk(2, " paragraph grows."));

    await expect(harness.frame.locator(".msg-assistant p").last()).toHaveText(
      "Second paragraph grows.",
    );
    expect(await selected()).toBe("First paragraph.");
    harness.assertHealthy();
  });

  test("keeps selected text in an opened thought", async ({ page }) => {
    const { harness, deliver } = await mountWorking(page);
    const body = (await openThought(harness)).locator(".thought-body");
    await body.selectText();

    await deliver(toolUpdate(5, "read src/auth/session.ts"));

    await expect(harness.frame.locator(".tool-title")).toHaveCount(2);
    expect(await body.evaluate(() => String(document.getSelection()))).toBe(THOUGHT);
    harness.assertHealthy();
  });

  test("shows a finished tool's duration even after its running timer ticked past it", async ({
    page,
  }) => {
    const toolEvent = (seq: number, msBeforeNow: number, status: string): MockEvent => ({
      seq,
      ts: new Date(FIXED_NOW_MS - msBeforeNow).toISOString(),
      type: "tool_call",
      tool_call_id: "tc-run",
      title: "npm test",
      status,
    });
    const { harness, deliver } = await mountWorking(page, [toolEvent(1, 3_000, "in_progress")]);
    const timer = harness.frame.locator(".tool-timer");
    await expect(timer).toHaveText("3s");
    await page.clock.setFixedTime(new Date(FIXED_NOW_MS + 10_000));
    await expect(timer).toHaveText("13s");

    await deliver(toolEvent(2, 0, "completed"));

    await expect(harness.frame.locator(".tool-status")).toHaveText("completed");
    await expect(timer).toHaveText("3s");
    harness.assertHealthy();
  });

  test("keeps focus on a conversation that moves in the picker", async ({ page }) => {
    const picker = (conversations: typeof MULTI_CONVERSATIONS) =>
      makePollPayload({ conversation_id: null, available_conversations: conversations });
    const harness = await mountSidebar(page, { initialPoll: picker(MULTI_CONVERSATIONS) });
    await harness.frame.getByRole("button", { name: /Select another conversation/ }).click();
    // The last one: placing works from the end, so this is the node that gets moved.
    const last = harness.frame.locator(".conv-item").last();
    const id = await last.locator(".conv-item-id").innerText();
    await last.focus();

    const reordered = picker([...MULTI_CONVERSATIONS].reverse());
    harness.setPollHandler(reordered);
    await harness.sendNotification("ui/notifications/tool-result", {
      structuredContent: reordered,
    });

    const moved = harness.frame.locator(".conv-item").first();
    await expect(moved.locator(".conv-item-id")).toHaveText(id);
    await expect(moved).toBeFocused();
    harness.assertHealthy();
  });

  test("switches workers, renders stream artifacts, warnings, and closes active worker", async ({
    page,
  }) => {
    const closedIds = new Set<string>();
    const currentWorkers = () =>
      [WORKER_AUTH, WORKER_UI, WORKER_ERR].map((w) =>
        closedIds.has(w.worker_id) ? { ...w, status: "closed" as const } : w,
      );
    const harness = await mountSidebar(page, {
      initialPoll: (args) => {
        const workers = currentWorkers();
        if (args.worker_id === WORKER_ERR.worker_id && !closedIds.has(WORKER_ERR.worker_id)) {
          return makePollPayload({
            workers,
            active_worker_id: WORKER_ERR.worker_id,
            events: ERROR_EVENTS,
            next_seq: 4,
          });
        }
        return makePollPayload({
          workers,
          active_worker_id: WORKER_AUTH.worker_id,
          events: AUTH_EVENTS,
          next_seq: 10,
        });
      },
      onToolCall: (name, args) => {
        if (name === "close_worker" && typeof args.worker_id === "string") {
          closedIds.add(args.worker_id);
          return { structuredContent: { worker_id: args.worker_id, status: "closed" } };
        }
        return undefined;
      },
    });

    const stream = harness.frame.locator("#stream");
    const userCard = stream.locator(".msg-card.user");
    await expect(userCard).toContainText("session refresh middleware");
    await expect(userCard).toHaveCSS("border-radius", "18px");
    await expect
      .poll(async () => {
        const cardBox = await userCard.boundingBox();
        const streamBox = await stream.boundingBox();
        if (!cardBox || !streamBox) return null;
        return {
          rightAligned: Math.abs(cardBox.x + cardBox.width - (streamBox.x + streamBox.width)) <= 24,
          narrowerThanStream: cardBox.width <= streamBox.width * 0.86,
        };
      })
      .toEqual({ rightAligned: true, narrowerThanStream: true });
    await expect(stream.locator(".msg-assistant h3")).toHaveText("Findings");
    await expect(stream.locator(".msg-assistant pre code")).toContainText("singleFlight");
    await expect(stream.locator(".steer-divider.applied .steer-tag")).toHaveText("applied");
    await expect(stream.locator(".steer-divider:not(.applied) .steer-tag")).toHaveText("pending");
    const receivedPeer = stream.locator(".msg-card.peer.peer-received");
    await expect(receivedPeer).toContainText("ui-polisher → auth-auditor");
    await expect(receivedPeer.locator(".peer-status")).toHaveText("received");
    for (const locator of [
      stream.locator(".steer-divider.applied"),
      stream.locator(".steer-divider:not(.applied)"),
      receivedPeer,
    ]) {
      await expect
        .poll(async () => {
          const cardBox = await locator.boundingBox();
          const streamMetrics = await stream.evaluate((el) => {
            const style = getComputedStyle(el);
            const padLeft = Number.parseFloat(style.paddingLeft);
            const padRight = Number.parseFloat(style.paddingRight);
            const rect = el.getBoundingClientRect();
            return {
              right: rect.right - padRight,
              contentWidth: el.clientWidth - padLeft - padRight,
            };
          });
          if (!cardBox) return null;
          return {
            rightAligned: Math.abs(cardBox.x + cardBox.width - streamMetrics.right) <= 1,
            widthIs80Pct: Math.abs(cardBox.width / streamMetrics.contentWidth - 0.8) <= 0.02,
          };
        })
        .toEqual({ rightAligned: true, widthIs80Pct: true });
    }

    // Expand work group to verify thought, tool call (deduped), and inline diff rendering
    await stream.locator(".work-group > summary").click();
    await expect(stream.locator("details.thought summary")).toContainText("Thought");
    await expect(stream.locator("details.tool")).toHaveCount(2);
    await expect(stream.locator("details.tool .tool-title").first()).toHaveText(
      "grep_search src/auth",
    );
    await expect(stream.locator("details.tool .tool-status").first()).toHaveText("completed");
    await expect(stream.locator(".diff-del")).toContainText("refreshToken(session.id)");
    await expect(stream.locator(".diff-add")).toContainText("singleFlight");

    // Switch to error worker
    await harness.frame.locator("#switcher .pill .pill-select").nth(2).click();
    await expect(harness.frame.locator("#warningsBar")).toBeVisible();
    await expect(harness.frame.locator("#warningsBar")).toContainText("downgraded to 'high'");
    await expect(stream.locator(".msg-card.error")).toContainText("biome lint reported 2 unused");

    // Close active worker via its tab close button
    await harness.frame.locator("#switcher .pill .pill-close").nth(2).click();
    await expect(harness.frame.locator("#toast")).toContainText("Worker closed");
    const closeCalls = await harness.getToolCalls("close_worker");
    expect(closeCalls).toHaveLength(1);
    expect(closeCalls[0]?.args.worker_id).toBe(WORKER_ERR.worker_id);
    await expect(harness.frame.locator("#switcher .pill")).toHaveCount(2);
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  test("updates interleaved tool action rows in place without duplicating", async ({ page }) => {
    const baseEvents: MockEvent[] = [
      {
        seq: 1,
        ts: "2026-12-27T11:59:55.000Z",
        type: "tool_call",
        tool_call_id: "tc-review-1",
        title: "rolane as reviewer submit-review --dry-run --head 702d45d --event REQUEST_CHANGES",
        status: "in_progress",
        raw_input: { dryRun: true },
      },
      {
        seq: 2,
        ts: "2026-12-27T11:59:56.000Z",
        type: "tool_call",
        tool_call_id: "tc-status-2",
        title: "rolane status",
        status: "completed",
      },
    ];
    let currentEvents: MockEvent[] = [...baseEvents];
    let nextSeq = 2;

    const harness = await mountSidebar(page, {
      initialPoll: () =>
        makePollPayload({
          workers: [{ ...WORKER_AUTH, status: "running", last_seq: nextSeq }],
          active_worker_id: WORKER_AUTH.worker_id,
          events: currentEvents,
          next_seq: nextSeq,
        }),
    });

    const stream = harness.frame.locator("#stream");
    await stream.locator(".work-group > summary").click();
    const tools = stream.locator("details.tool");
    await expect(tools).toHaveCount(2);
    await expect(tools.nth(0).locator(".tool-status")).toHaveText("in_progress");
    await expect(tools.nth(1).locator(".tool-title")).toHaveText("rolane status");

    // Expand the first row before its completion update arrives
    await tools.nth(0).locator("summary").click();
    await expect(tools.nth(0)).toHaveAttribute("open", "");

    currentEvents = [
      ...baseEvents,
      {
        seq: 3,
        ts: "2026-12-27T11:59:57.000Z",
        type: "tool_call_update",
        tool_call_id: "tc-review-1",
        title: "rolane as reviewer submit-review --dry-run --head 702d45d --event REQUEST_CHANGES",
        status: "completed",
        raw_output: { submitted: false, dryRun: true },
      },
    ];
    nextSeq = 3;

    await harness.sendNotification("ui/notifications/tool-result", {
      structuredContent: makePollPayload({
        workers: [{ ...WORKER_AUTH, status: "idle", last_seq: nextSeq }],
        active_worker_id: WORKER_AUTH.worker_id,
        events: currentEvents,
        next_seq: nextSeq,
      }),
    });

    await expect(tools).toHaveCount(2);
    await expect(tools.nth(0).locator(".tool-title")).toContainText(
      "rolane as reviewer submit-review --dry-run",
    );
    await expect(tools.nth(0).locator(".tool-status")).toHaveText("completed");
    await expect(tools.nth(0).locator(".tool-timer")).toHaveText("2s");
    await expect(tools.nth(0)).toHaveAttribute("open", "");
    await expect(tools.nth(0).locator(".tool-body")).toContainText("submitted");
    await expect(tools.nth(1).locator(".tool-title")).toHaveText("rolane status");
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  test("transitions queued peer message cards in place without duplicating", async ({ page }) => {
    const initialEvents: MockEvent[] = [
      {
        seq: 1,
        ts: TS,
        type: "peer_message",
        sender: WORKER_UI.worker_id,
        recipient: WORKER_AUTH.worker_id,
        status: "queued",
        text: "Blocked follow-up",
      },
      {
        seq: 2,
        ts: TS,
        type: "peer_message",
        sender: WORKER_UI.worker_id,
        recipient: WORKER_AUTH.worker_id,
        status: "queued",
        text: "Received follow-up",
      },
      {
        seq: 3,
        ts: TS,
        type: "peer_message",
        sender: WORKER_AUTH.worker_id,
        recipient: WORKER_UI.worker_id,
        status: "sent",
        text: "Outgoing status",
      },
      {
        seq: 4,
        ts: TS,
        type: "assistant_chunk",
        text: "First part ",
      },
    ];
    let currentEvents: MockEvent[] = [...initialEvents];
    let nextSeq = 4;

    const harness = await mountSidebar(page, {
      initialPoll: () =>
        makePollPayload({
          workers: [{ ...WORKER_AUTH, status: "running", last_seq: nextSeq }, WORKER_UI],
          active_worker_id: WORKER_AUTH.worker_id,
          events: currentEvents,
          next_seq: nextSeq,
        }),
    });

    const cards = harness.frame.locator(".msg-card.peer");
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(0)).toHaveClass(/peer-queued/);
    await expect(cards.nth(1)).toHaveClass(/peer-queued/);
    await expect(cards.nth(2)).toHaveClass(/peer-sent/);

    currentEvents = [
      ...initialEvents,
      { seq: 5, ts: TS, type: "peer_message_updated", target_seq: 1, status: "blocked" },
      { seq: 6, ts: TS, type: "peer_message_updated", target_seq: 3, status: "delivered" },
      { seq: 7, ts: TS, type: "assistant_chunk", text: "second part." },
      { seq: 8, ts: TS, type: "peer_message_updated", target_seq: 2, status: "received" },
      { seq: 9, ts: TS, type: "assistant_chunk", text: "Received turn reply." },
    ];
    nextSeq = 9;

    await harness.sendNotification("ui/notifications/tool-result", {
      structuredContent: makePollPayload({
        workers: [{ ...WORKER_AUTH, status: "idle", last_seq: nextSeq }, WORKER_UI],
        active_worker_id: WORKER_AUTH.worker_id,
        events: currentEvents,
        next_seq: nextSeq,
      }),
    });

    await expect(cards).toHaveCount(3);
    await expect(cards.nth(0)).toHaveClass(/peer-blocked/);
    await expect(cards.nth(0).locator(".peer-status")).toHaveText("blocked");
    await expect(cards.nth(1)).toHaveClass(/peer-received/);
    await expect(cards.nth(1).locator(".peer-status")).toHaveText("received");
    await expect(cards.nth(2)).toHaveClass(/peer-delivered/);
    await expect(cards.nth(2).locator(".peer-status")).toHaveText("delivered");
    const assistantBlocks = harness.frame.locator(".msg-assistant");
    await expect(assistantBlocks).toHaveCount(2);
    await expect(assistantBlocks.nth(0)).toContainText("First part second part.");
    await expect(assistantBlocks.nth(1)).toContainText("Received turn reply.");
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });
});

test.describe("Telra sidebar code blocks", () => {
  const LONG_LINE = `ISSUES: ${"the verdict sentence keeps going ".repeat(8)}`.trim();
  const reply = (seq: number, text: string): MockEvent => ({
    seq,
    ts: TS,
    type: "assistant_chunk",
    text,
  });
  const fenced = (lang: string) => `\`\`\`${lang}\n${LONG_LINE}\n\`\`\`\n`;
  const overflows = (pre: Element) => pre.scrollWidth > pre.clientWidth;

  test("wraps an untagged block and scrolls a code block", async ({ page }) => {
    const { harness } = await mountWorking(page, [reply(1, `${fenced("")}\n${fenced("ts")}`)]);
    const blocks = harness.frame.locator(".code-block pre");

    await expect(blocks).toHaveCount(2);
    expect(await blocks.nth(0).evaluate(overflows)).toBe(false);
    expect(await blocks.nth(1).evaluate(overflows)).toBe(true);
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  test("keeps the chosen wrapping while the reply streams", async ({ page }) => {
    const { harness, deliver } = await mountWorking(page, [reply(1, fenced("ts"))]);
    const block = harness.frame.locator(".code-block");
    const toggle = block.getByRole("button", { name: "Wrap lines" });

    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(await block.locator("pre").evaluate(overflows)).toBe(false);

    await deliver(reply(2, "\nDone."));

    await expect(harness.frame.locator(".msg-assistant")).toContainText("Done.");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(block).toHaveAttribute("data-wrap", "on");

    await toggle.click();
    await expect(block).toHaveAttribute("data-wrap", "off");
    expect(await block.locator("pre").evaluate(overflows)).toBe(true);
    harness.assertHealthy();
  });
});
