import { expect, type Locator, test } from "@playwright/test";
import { makePollPayload, PERMISSION_EVENTS, WORKER_DB } from "./fixtures.ts";
import { mountSidebar, type SidebarHarness } from "./host.ts";

const LONG_PROMPT_LINES = 20;

async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) throw new Error("element is not rendered");
  return bounds;
}

/** Shows a long toast without depending on any one action, and returns its settled bounds. */
async function showLongToast(harness: SidebarHarness) {
  const toast = harness.frame.locator("#toast");
  await toast.evaluate((el) => {
    el.textContent = "Ambiguous @reviewer (w-review-1234, w-review-5678, w-review-9012)";
    el.classList.add("show");
  });
  await expect(toast).toHaveCSS("opacity", "1");
  return box(toast);
}

test.describe("Telra sidebar toast placement", () => {
  test("sits below the top bar and clear of an expanded composer", async ({ page }) => {
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [WORKER_DB],
        active_worker_id: WORKER_DB.worker_id,
        events: PERMISSION_EVENTS,
        next_seq: 7,
      }),
    });
    await harness.frame.locator("#promptInput").fill("line\n".repeat(LONG_PROMPT_LINES));

    const toast = await showLongToast(harness);
    const topbar = await box(harness.frame.locator("#topbar"));
    const composer = await box(harness.frame.locator("#composerWrap"));

    expect(toast.y).toBeGreaterThanOrEqual(topbar.y + topbar.height);
    expect(toast.y + toast.height).toBeLessThanOrEqual(composer.y);
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  test("stays at the top when the top bar and composer are hidden", async ({ page }) => {
    const harness = await mountSidebar(page, { initialize: "pending" });
    await expect(harness.frame.locator("#composerWrap")).toBeHidden();

    const toast = await showLongToast(harness);
    const stream = await box(harness.frame.locator("#stream"));

    expect(toast.y).toBeGreaterThanOrEqual(stream.y);
    expect(toast.y + toast.height).toBeLessThan(stream.y + stream.height / 2);
    harness.assertHealthy();
  });
});
