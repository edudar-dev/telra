import { expect, type Page, test } from "@playwright/test";
import {
  AUTH_EVENTS,
  type MockEvent,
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
});
