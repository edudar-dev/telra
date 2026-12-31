import { expect, type Page, test } from "@playwright/test";
import { makePollPayload, PENDING_PERMISSIONS, PERMISSION_EVENTS, WORKER_DB } from "./fixtures.ts";
import { mountSidebar, type ToolCallResponse } from "./host.ts";

const payload = (pending: typeof PENDING_PERMISSIONS) =>
  makePollPayload({
    workers: [WORKER_DB],
    active_worker_id: WORKER_DB.worker_id,
    events: PERMISSION_EVENTS,
    pending_permissions: pending,
    next_seq: 7,
  });

/** A sidebar with one permission card, whose server drops the request once it is answered. */
async function mountPermission(page: Page, resolution: ToolCallResponse = {}) {
  const harness = await mountSidebar(page, { initialPoll: payload(PENDING_PERMISSIONS) });
  harness.setToolHandler((name) => {
    if (name !== "resolve_permission" && name !== "steer_worker") return undefined;
    if (!resolution.isError) harness.setPollHandler(payload([]));
    return resolution;
  });
  return harness;
}

test.describe("Telra sidebar permission notice", () => {
  test("the answered card collapses into a notice in its place, then leaves", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const harness = await mountPermission(page);
    const card = harness.frame.locator("#stream .perm-card");
    const notice = harness.frame.locator("#stream .perm-notice");

    await card.locator(".perm-submit-btn").click();

    await expect(notice).toHaveText("Permission allow_once");
    await expect(card).toHaveCount(0);
    // The composer leaves its deny mode once the server drops the request.
    await expect(harness.frame.locator("#steerBtn")).toHaveAttribute("aria-label", "Steer");
    await expect(notice).not.toHaveCSS("animation-name", "none");
    await expect(harness.frame.locator("#toast")).not.toHaveClass(/show/);
    await expect(harness.frame.locator("#toast")).toHaveText("Permission allow_once");
    await expect(notice).toHaveCount(0);
    await expect(card).toHaveCount(0);
    harness.assertHealthy();
  });

  test("denying by steering turns the card into the notice too", async ({ page }) => {
    const harness = await mountPermission(page);

    await harness.frame.locator("#promptInput").fill("Print the SQL instead");
    await harness.frame.locator("#promptInput").press("Enter");

    const notice = harness.frame.locator("#stream .perm-notice");
    await expect(notice).toHaveText("Denied & steered");
    await expect(notice).toHaveCSS("animation-name", "none");
    await expect(harness.frame.locator("#toast")).not.toHaveClass(/show/);
    await expect(notice).toHaveCount(0);
    harness.assertHealthy();
  });

  test("a rejected decision keeps the card", async ({ page }) => {
    const harness = await mountPermission(page, {
      isError: true,
      content: [{ type: "text", text: "PERMISSION_NOT_FOUND" }],
    });

    await harness.frame.locator("#stream .perm-submit-btn").click();

    await expect(harness.frame.locator("#errorNotice")).toBeVisible();
    await expect(harness.frame.locator("#stream .perm-card")).toBeVisible();
    await expect(harness.frame.locator("#stream .perm-notice")).toHaveCount(0);
  });
});
