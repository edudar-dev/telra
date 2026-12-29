import { expect, type Page, test } from "@playwright/test";
import {
  AUTH_EVENTS,
  FIXED_NOW_MS,
  type MockEvent,
  MULTI_CONVERSATIONS,
  makePollPayload,
  PENDING_PERMISSIONS,
  WORKER_AUTH,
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
});
