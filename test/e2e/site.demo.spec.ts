import { expect, type Page, test } from "@playwright/test";
import { SITE_URL, type SiteHarness, serveSite } from "./site-page.ts";

const DEMO_REPLY = "This demo has no agent behind it.";

test.use({ viewport: { width: 1280, height: 900 }, colorScheme: "light" });

let site: SiteHarness;

const sidebar = (page: Page) => page.frameLocator("#sidebar iframe");
const openTab = (page: Page, name: string) =>
  sidebar(page).locator("#switcher .pill-select", { hasText: name }).click();

async function openDemo(page: Page): Promise<void> {
  await page.goto(SITE_URL);
  await page.locator("#sidebar .pane").scrollIntoViewIfNeeded();
  await expect(page.locator("#sidebar .pane.live")).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  site = await serveSite(page);
});

test.afterEach(() => {
  expect(site.consoleErrors).toEqual([]);
  expect(site.externalRequests).toEqual([]);
});

test("loads the sidebar with the three demo workers", async ({ page }) => {
  await openDemo(page);
  await expect(sidebar(page).locator("#switcher .pill")).toContainText([
    "auth-auditor",
    "ui-polisher",
    "db-migrator",
  ]);
});

test("steers the running worker and tells the page which tab is open", async ({ page }) => {
  await openDemo(page);
  await openTab(page, "ui-polisher");
  await expect(page.locator("#worker-ui")).toBeChecked();

  const input = sidebar(page).locator("#promptInput");
  await input.fill("Keep the labels short.");
  await input.press("Enter");

  await expect(sidebar(page).locator("#stream")).toContainText("Keep the labels short.");
  await expect(sidebar(page).locator("#stream")).toContainText(DEMO_REPLY);
});

test("answers the permission request and starts over", async ({ page }) => {
  await openDemo(page);
  await openTab(page, "db-migrator");
  await expect(sidebar(page).locator(".perm-card")).toBeVisible();

  await sidebar(page).locator(".perm-submit-btn").click();

  await expect(sidebar(page).locator("#stream")).toContainText("The dry run applied");
  await expect(page.locator("#db-answered")).toBeChecked();

  await page.getByRole("button", { name: "Start over" }).click();
  await expect(page.locator("#sidebar iframe")).toHaveCount(1);
  await openTab(page, "db-migrator");
  await expect(sidebar(page).locator(".perm-card")).toBeVisible();
});

test("skips the permission request", async ({ page }) => {
  await openDemo(page);
  await openTab(page, "db-migrator");

  await sidebar(page).locator(".perm-skip-btn").click();

  await expect(sidebar(page).locator("#stream")).toContainText("Stopped before the dry run");
  await expect(sidebar(page).locator(".perm-card")).toHaveCount(0);
});

test.describe("without scripts", () => {
  test.use({ javaScriptEnabled: false });

  test("shows a screenshot of the sidebar", async ({ page }) => {
    await page.goto(SITE_URL);
    const screenshot = page.locator("#sidebar .pane img");
    await expect(screenshot).toBeVisible();
    await expect
      .poll(() => screenshot.evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBeGreaterThan(0);
  });
});

test("shows the example call of the open tab", async ({ page }) => {
  await openDemo(page);
  await expect(page.locator('.tool-call[data-worker="auth"]')).toBeVisible();

  await openTab(page, "ui-polisher");

  await expect(page.locator('.tool-call[data-worker="ui"]')).toBeVisible();
  await expect(page.locator('.tool-call[data-worker="auth"]')).toBeHidden();
});

test("keeps a worker closed when its turn would have ended later", async ({ page }) => {
  await openDemo(page);
  const tabs = sidebar(page).locator("#switcher .pill");
  const steer = async (text: string) => {
    const input = sidebar(page).locator("#promptInput");
    await input.fill(text);
    await input.press("Enter");
  };
  await openTab(page, "ui-polisher");
  await steer("Keep the labels short.");
  await tabs.filter({ hasText: "ui-polisher" }).locator(".pill-close").click();
  await expect(tabs).toHaveCount(2);

  // The reply to a later message arrives after the closed worker's turn was due to end.
  await openTab(page, "auth-auditor");
  await steer("Add a test.");
  await expect(sidebar(page).locator("#stream")).toContainText(DEMO_REPLY);

  await expect(tabs).toHaveCount(2);
});
