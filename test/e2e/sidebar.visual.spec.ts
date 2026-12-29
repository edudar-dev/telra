import { expect, test } from "@playwright/test";
import {
  AUTH_EVENTS,
  ERROR_EVENTS,
  LARGE_PROMPT_EVENTS,
  MULTI_CONVERSATIONS,
  makePollPayload,
  PENDING_PERMISSIONS,
  PERMISSION_EVENTS,
  THEME_PRESETS,
  WORKER_AUTH,
  WORKER_DB,
  WORKER_ERR,
  WORKER_UI,
} from "./fixtures.ts";
import { mountSidebar } from "./host.ts";

test.describe("Telra sidebar visuals", () => {
  for (const { initialize, message } of [
    { initialize: "pending", message: "Connecting…" },
    { initialize: "error", message: "Couldn't connect to Antigravity" },
  ] as const) {
    test(`initialization ${initialize}`, async ({ page }) => {
      const harness = await mountSidebar(page, {
        hostContext: THEME_PRESETS.defaultDark,
        initialize,
      });
      await expect(harness.frame.locator("#stream .empty")).toContainText(message);
      await expect(page).toHaveScreenshot(`initialize-${initialize}.png`);
      harness.assertHealthy();
    });
  }

  test("empty multi-conversation picker", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: makePollPayload({
        conversation_id: null,
        available_conversations: MULTI_CONVERSATIONS,
      }),
    });
    await expect(harness.frame.locator("#stream .empty")).toContainText(
      "Waiting for sub-agents in this conversation",
    );
    await harness.frame.locator("#stream .empty-browse-btn").click();
    const items = harness.frame.locator("#stream .conv-item");
    await expect(items).toHaveCount(2);
    await page.mouse.move(0, 0);
    await expect
      .poll(() =>
        items.evaluateAll((els) => {
          const [first, second] = els;
          if (!first || !second) return false;
          const a = getComputedStyle(first);
          const b = getComputedStyle(second);
          return (
            !first.matches(":hover") &&
            a.backgroundColor === b.backgroundColor &&
            a.borderColor === b.borderColor
          );
        }),
      )
      .toBe(true);
    await expect(page).toHaveScreenshot("empty-picker.png");
    harness.assertHealthy();
  });

  test("active stream — default dark", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH, WORKER_UI],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });
    await harness.frame.locator(".work-group > summary").click();
    await expect(harness.frame.locator(".diff-add")).toBeVisible();
    await expect(page).toHaveScreenshot("active-stream-dark.png");
    harness.assertHealthy();
  });

  test("active stream — default light", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultLight,
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH, WORKER_UI],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });
    await harness.frame.locator(".work-group > summary").click();
    await expect(harness.frame.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(page).toHaveScreenshot("active-stream-light.png");
    harness.assertHealthy();
  });

  test("active stream — strong contrast dark", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.strongDark,
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH, WORKER_UI],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });
    await expect(harness.frame.locator("html")).toHaveAttribute("data-contrast", "strong");
    await expect(harness.frame.locator(".msg-assistant h3")).toBeVisible();
    await expect(page).toHaveScreenshot("active-stream-strong-contrast.png");
    harness.assertHealthy();
  });

  test("active stream — Tokyo Night preset", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.tokyoNight,
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH, WORKER_UI],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });
    await expect(harness.frame.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(harness.frame.locator("html")).toHaveCSS("--color-background-primary", "#1a1b26");
    await expect(harness.frame.locator(".msg-assistant h3")).toBeVisible();
    await expect(page).toHaveScreenshot("active-stream-tokyo-night.png");
    harness.assertHealthy();
  });

  test("active stream — Solarized Light preset", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.solarizedLight,
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH, WORKER_UI],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });
    await expect(harness.frame.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(harness.frame.locator("html")).toHaveCSS("--color-background-primary", "#fdf6e3");
    await expect(harness.frame.locator(".msg-assistant h3")).toBeVisible();
    await expect(page).toHaveScreenshot("active-stream-solarized-light.png");
    harness.assertHealthy();
  });

  test("pending permission prompt card", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: makePollPayload({
        workers: [WORKER_DB],
        active_worker_id: WORKER_DB.worker_id,
        events: PERMISSION_EVENTS,
        pending_permissions: PENDING_PERMISSIONS,
        next_seq: 7,
      }),
    });
    await expect(harness.frame.locator(".perm-card")).toBeVisible();
    await expect(page).toHaveScreenshot("permission-card.png");
    harness.assertHealthy();
  });

  test("pending permission prompt card — default light", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultLight,
      initialPoll: makePollPayload({
        workers: [WORKER_DB],
        active_worker_id: WORKER_DB.worker_id,
        events: PERMISSION_EVENTS,
        pending_permissions: PENDING_PERMISSIONS,
        next_seq: 7,
      }),
    });
    await expect(harness.frame.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(harness.frame.locator(".perm-card")).toBeVisible();
    await expect(page).toHaveScreenshot("permission-card-light.png");
    harness.assertHealthy();
  });

  test("error card and warnings bar", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: makePollPayload({
        workers: [WORKER_ERR],
        active_worker_id: WORKER_ERR.worker_id,
        events: ERROR_EVENTS,
        next_seq: 4,
      }),
    });
    await expect(harness.frame.locator(".msg-card.error")).toBeVisible();
    await expect(harness.frame.locator("#warningsBar")).toBeVisible();
    await expect(page).toHaveScreenshot("error-and-warnings.png");
    harness.assertHealthy();
  });

  test("model and thinking-effort popover open", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH, WORKER_UI],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });
    await harness.frame.locator("#modelPickerBtn").click();
    await harness.frame
      .locator("#modelPopover")
      .getByRole("menuitemradio", { name: /Gemini Helium/ })
      .hover();
    await expect(harness.frame.locator(".effort-flyout.open")).toBeVisible();
    await expect(page).toHaveScreenshot("model-popover-open.png");
    harness.assertHealthy();
  });

  test("local permissions popover open", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH, WORKER_UI],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });
    await harness.frame.locator("#permPickerBtn").click();
    await expect(harness.frame.locator("#permPopover.open")).toBeVisible();
    await expect(page).toHaveScreenshot("perm-popover-open.png");
    harness.assertHealthy();
  });

  test("mention autocomplete popover open", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH, WORKER_UI],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });
    await expect(harness.frame.locator("#switcher .pill")).toHaveCount(2);
    await harness.frame.locator("#promptInput").fill("@");
    await expect(harness.frame.locator("#mentionPopover.open .mention-item")).toHaveCount(2);
    await expect(page).toHaveScreenshot("mention-popover-open.png");
    harness.assertHealthy();
  });

  test("large prompt collapsed and expanded", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH],
        active_worker_id: WORKER_AUTH.worker_id,
        events: LARGE_PROMPT_EVENTS,
        next_seq: 3,
      }),
    });
    const card = harness.frame.locator(".msg-card.user").first();
    await expect(card).toHaveClass(/collapsible/);
    await expect(page).toHaveScreenshot("large-prompt-collapsed.png");
    await card.click();
    await expect(card).toHaveClass(/expanded/);
    await page.mouse.move(0, 0);
    await expect(page).toHaveScreenshot("large-prompt-expanded.png");
    harness.assertHealthy();
  });
});
