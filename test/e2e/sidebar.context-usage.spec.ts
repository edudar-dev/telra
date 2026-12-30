import { expect, test } from "@playwright/test";
import {
  AUTH_EVENTS,
  makePollPayload,
  THEME_PRESETS,
  WORKER_AUTH,
  WORKER_DB,
  WORKER_ERR,
  WORKER_UI,
} from "./fixtures.ts";
import { mountSidebar } from "./host.ts";

test.describe("Telra sidebar context usage", () => {
  test("renders context usage ring in composer actions with levels, tooltip, no clipping at 400px, and hides when absent", async ({
    page,
  }) => {
    const workerNormal = {
      ...WORKER_AUTH,
      context_usage: { used: 53000, size: 200000 },
    };
    const workerWarn = {
      ...WORKER_UI,
      context_usage: { used: 160000, size: 200000 },
    };
    const workerHigh = {
      ...WORKER_ERR,
      context_usage: { used: 220000, size: 200000 },
    };
    const workerNone = { ...WORKER_DB };

    const workers = [workerNormal, workerWarn, workerHigh, workerNone];
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: (args) => {
        const selected =
          typeof args.worker_id === "string" && workers.some((w) => w.worker_id === args.worker_id)
            ? args.worker_id
            : workerNormal.worker_id;
        return makePollPayload({
          workers,
          active_worker_id: selected,
          events: AUTH_EVENTS,
          next_seq: 10,
        });
      },
    });

    const activeTab = harness.frame.locator("#switcher .pill.active .pill-select");
    await expect(activeTab).toHaveAttribute(
      "title",
      `${workerNormal.name} · ${workerNormal.status} · seq ${workerNormal.last_seq}`,
    );
    await expect(activeTab).toHaveAttribute(
      "aria-label",
      `${workerNormal.name} · ${workerNormal.status} · seq ${workerNormal.last_seq}`,
    );

    const indicator = harness.frame.locator("#contextUsage");
    const popover = harness.frame.locator("#contextPopover");
    await expect(indicator).toBeVisible();
    await expect(indicator).toHaveAttribute("type", "button");
    await expect(indicator).toHaveAttribute("aria-haspopup", "dialog");
    await expect(indicator).toHaveAttribute("aria-expanded", "false");
    await expect(indicator).toHaveAttribute("aria-label", /53,000 \/ 200,000 tokens \(27%\)/);
    await expect(indicator).toHaveAttribute("data-level", "normal");
    await expect(indicator).toHaveAttribute("title", /53,000 \/ 200,000 tokens \(27%\)/);
    await expect(popover).toBeHidden();

    const actionsBox = await harness.frame.locator(".composer-actions").boundingBox();
    const configBox = await harness.frame.locator("#configBar").boundingBox();
    const interruptBox = await harness.frame.locator("#interruptBtn").boundingBox();
    const indicatorBox = await indicator.boundingBox();
    expect(actionsBox).not.toBeNull();
    expect(configBox).not.toBeNull();
    expect(interruptBox).not.toBeNull();
    expect(indicatorBox).not.toBeNull();
    if (!actionsBox || !configBox || !interruptBox || !indicatorBox) {
      throw new Error("Expected composer-actions, configBar, interruptBtn, and indicator boxes");
    }
    expect(configBox.x + configBox.width).toBeLessThanOrEqual(indicatorBox.x + 1);
    expect(indicatorBox.x + indicatorBox.width).toBeLessThanOrEqual(interruptBox.x + 1);
    expect(indicatorBox.x + indicatorBox.width).toBeLessThanOrEqual(
      actionsBox.x + actionsBox.width + 1,
    );

    // Click opens Context Window breakdown popover (without any Usage/quota section)
    await indicator.click();
    await expect(indicator).toHaveAttribute("aria-expanded", "true");
    await expect(popover).toBeVisible();
    await expect(popover).toHaveAttribute("data-level", "normal");
    await expect(popover.locator(".context-popover-title")).toHaveText("Context Window");
    await expect(popover.locator(".context-popover-pct")).toHaveText("27% used");
    await expect(popover.locator(".context-popover-total")).toHaveText("53K of 200K tokens");
    await expect(popover.getByRole("meter")).toHaveAttribute("aria-valuenow", "27");
    await expect(popover.getByRole("meter")).toHaveAttribute(
      "aria-valuetext",
      "53,000 / 200,000 tokens (27%)",
    );
    await expect(popover).toContainText("Used");
    await expect(popover).toContainText("53K");
    await expect(popover).toContainText("Free");
    await expect(popover).toContainText("147K");
    await expect(popover).not.toContainText("Weekly limit");
    await expect(popover).not.toContainText("5h limit");
    await expect(popover).not.toContainText("Gemini Models");

    const popBox = await popover.boundingBox();
    expect(popBox).not.toBeNull();
    if (!popBox) throw new Error("Expected contextPopover bounding box");
    expect(popBox.x).toBeGreaterThanOrEqual(actionsBox.x - 1);
    expect(popBox.x + popBox.width).toBeLessThanOrEqual(actionsBox.x + actionsBox.width + 1);
    expect(popBox.y + popBox.height).toBeLessThanOrEqual(indicatorBox.y + 1);
    await harness.assertNoHorizontalOverflow();

    // Escape closes and returns focus to the trigger
    await indicator.press("Escape");
    await expect(popover).toBeHidden();
    await expect(indicator).toHaveAttribute("aria-expanded", "false");
    await expect(indicator).toBeFocused();

    // Keyboard activation re-opens; outside click closes
    await indicator.press("Enter");
    await expect(popover).toBeVisible();
    await harness.frame.locator("#stream").click({ position: { x: 10, y: 10 } });
    await expect(popover).toBeHidden();

    // Toggle click closes
    await indicator.click();
    await expect(popover).toBeVisible();
    await indicator.click();
    await expect(popover).toBeHidden();

    // Warn level
    await harness.frame.locator("#switcher button", { hasText: workerWarn.name }).click();
    await expect(indicator).toHaveAttribute("data-level", "warn");
    await indicator.click();
    await expect(popover).toHaveAttribute("data-level", "warn");
    await expect(popover.getByRole("meter")).toHaveAttribute("aria-valuenow", "80");
    await expect(popover.locator(".context-popover-pct")).toHaveText("80% used");
    await expect(popover.locator(".context-popover-total")).toHaveText("160K of 200K tokens");
    await expect(popover).toContainText("40K");

    // High level (>100% clamps aria-valuenow to 100 while preserving exact valuetext)
    await harness.frame.locator("#switcher button", { hasText: workerHigh.name }).click();
    await expect(popover).toBeHidden();
    await expect(indicator).toHaveAttribute("data-level", "high");
    await indicator.click();
    await expect(popover).toHaveAttribute("data-level", "high");
    await expect(popover.getByRole("meter")).toHaveAttribute("aria-valuenow", "100");
    await expect(popover.getByRole("meter")).toHaveAttribute(
      "aria-valuetext",
      "220,000 / 200,000 tokens (110%)",
    );
    await expect(popover.locator(".context-popover-pct")).toHaveText("110% used");
    await expect(popover.locator(".context-popover-total")).toHaveText("220K of 200K tokens");

    // Absent usage closes popover and hides indicator cleanly
    await harness.frame.locator("#switcher button", { hasText: workerNone.name }).click();
    await expect(popover).toBeHidden();
    await expect(indicator).toBeHidden();

    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  test("updates context popover in place across polls and keeps bar/dot visible in forced-colors", async ({
    page,
  }) => {
    let usage = { used: 50000, size: 200000 };
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: () =>
        makePollPayload({
          workers: [{ ...WORKER_AUTH, context_usage: usage }],
          active_worker_id: WORKER_AUTH.worker_id,
          events: AUTH_EVENTS,
          next_seq: 10,
        }),
    });

    const indicator = harness.frame.locator("#contextUsage");
    const popover = harness.frame.locator("#contextPopover");
    await indicator.click();
    await expect(popover).toBeVisible();
    await expect(popover.locator(".context-popover-pct")).toHaveText("25% used");

    // Mark the segment DOM node and verify live poll updates mutate it in place
    await popover.locator(".context-bar-segment").evaluate((el) => {
      el.setAttribute("data-same-node", "yes");
    });
    usage = { used: 160000, size: 200000 };
    await expect(popover.locator(".context-popover-pct")).toHaveText("80% used");
    await expect(popover.locator(".context-bar-segment")).toHaveAttribute("data-same-node", "yes");
    await expect(popover).toHaveAttribute("data-level", "warn");
    await expect(popover.locator('[data-context-value="used"]')).toHaveText("160K");
    await expect(popover.locator('[data-context-value="free"]')).toHaveText("40K");

    // Verify forced-colors keeps the bar segment and used dot painted in CanvasText across levels
    await page.emulateMedia({ forcedColors: "active" });
    const forced = await popover.evaluate((el) => {
      const read = (lvl: string) => {
        el.setAttribute("data-level", lvl);
        const seg = el.querySelector(".context-bar-segment");
        const dot = el.querySelector(".context-legend-dot.used");
        return {
          segBg: seg ? getComputedStyle(seg).backgroundColor : "",
          dotBg: dot ? getComputedStyle(dot).backgroundColor : "",
        };
      };
      const normal = read("normal");
      const warn = read("warn");
      const high = read("high");
      return { normal, warn, high };
    });
    expect(forced.warn.segBg).toBe(forced.normal.segBg);
    expect(forced.warn.dotBg).toBe(forced.normal.dotBg);
    expect(forced.high.segBg).toBe(forced.normal.segBg);
    expect(forced.high.dotBg).toBe(forced.normal.dotBg);
    harness.assertHealthy();
  });
});
