import { expect, test } from "@playwright/test";
import {
  AUTH_EVENTS,
  FIXED_NOW,
  makePollPayload,
  PENDING_PERMISSIONS,
  PERMISSION_EVENTS,
  WORKER_AUTH,
  WORKER_DB,
  WORKER_UI,
} from "./fixtures.ts";
import { mountSidebar } from "./host.ts";

test("Codex follows host tokens and theme changes in the same tab", async ({ page }) => {
  const harness = await mountSidebar(page, {
    host: "codex",
    hostContext: {
      theme: "dark",
      styles: {
        variables: {
          "--color-background-primary": "#111122",
          "--font-sans": "Arial",
          "--font-text-sm-size": "16px",
        },
      },
    },
  });
  const body = harness.frame.locator("body");
  const message = harness.frame.locator("#stream .empty");
  await expect(body).toHaveCSS("background-color", "rgb(17, 17, 34)");
  await expect(body).toHaveCSS("font-family", "Arial");
  await expect(body).toHaveCSS("font-size", "16px");
  await expect(message).toHaveCSS("font-size", "16px");
  await harness.sendNotification("ui/notifications/host-context-changed", {
    theme: "light",
    preset: "Solarized Light",
  });
  await expect(body).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await expect(body).toHaveCSS("font-size", "16px");
  await harness.sendNotification("ui/notifications/host-context-changed", {
    theme: "dark",
    styles: null,
    contrast: "high",
  });
  await expect(body).toHaveCSS("background-color", "rgb(33, 33, 33)");
  await expect(body).toHaveCSS("font-size", "14px");
  await expect(message).toHaveCSS("font-size", "14px");
  await expect(harness.frame.locator("html")).toHaveAttribute("data-contrast", "strong");
  await expect(harness.frame.locator("#telra-web-fonts")).toHaveCount(0);
  harness.assertHealthy();
});

const worker = {
  ...WORKER_AUTH,
  name: "auth",
  model: "gpt-5",
  config_options: {
    model: [{ value: "gpt-5", name: "GPT-5" }],
    thought_level: [{ group: "gpt-5", value: "high", name: "High" }],
    mode: [{ value: "default", name: "Request Review" }],
  },
};

// The CI runner and local Linux container use different system UI fonts.
const visualStyles = { variables: { "--font-sans": "Arial", "--font-mono": "monospace" } };

for (const theme of ["light", "dark"]) {
  const options = {
    host: "codex" as const,
    hostContext: { theme, conversationId: "conv-test-1", styles: visualStyles },
    initialPoll: makePollPayload({
      workers: [
        worker,
        { ...WORKER_UI, name: "ui", model: "gpt-5", config_options: worker.config_options },
      ],
      active_worker_id: worker.worker_id,
      events: [
        ...AUTH_EVENTS.filter((event) => event.seq <= 4).map((event) => ({
          ...event,
          title: "Search for refreshToken",
          raw_input: undefined,
          raw_output: undefined,
        })),
        {
          seq: 5,
          ts: FIXED_NOW,
          type: "assistant_chunk",
          text: "Updated `auth.ts:42` to share the refresh request.\n\n```ts\nreturn refreshOnce(id);\n```",
        },
      ],
      next_seq: 6,
    }),
  };
  test(`Codex stream in ${theme}`, async ({ page }) => {
    const harness = await mountSidebar(page, options);
    const frame = harness.frame;
    await frame.locator(".work-group > summary").click();
    await expect(frame.locator(".file-ref")).toContainText("auth.ts:42");
    await expect(frame.locator(".md pre")).toBeVisible();
    await expect(frame.locator(".pill.active")).toHaveCSS("border-radius", "999px");
    await expect(frame.locator(".composer")).toHaveCSS("border-radius", "20px");
    await expect(frame.locator(".composer-actions")).toBeVisible();
    await expect(frame.locator(".pill-select")).toHaveCount(2);
    await expect(frame.locator(".switcher")).toHaveJSProperty("scrollLeft", 0);
    expect(
      await frame.locator(".switcher").evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await expect(page).toHaveScreenshot(`codex-stream-${theme}.png`);
    harness.assertHealthy();
  });

  test(`Codex model menu in ${theme}`, async ({ page }) => {
    const harness = await mountSidebar(page, options);
    const frame = harness.frame;
    await frame.locator(".work-group > summary").click();
    await frame.locator("#modelPickerBtn").click();
    await expect(frame.locator("#modelPopover")).toBeVisible();
    await expect(page).toHaveScreenshot(`codex-model-${theme}.png`);
    harness.assertHealthy();
  });
}

test("Codex approval in a narrow, high contrast panel", async ({ page }) => {
  await page.setViewportSize({ width: 300, height: 800 });
  const harness = await mountSidebar(page, {
    host: "codex",
    hostContext: {
      theme: "dark",
      contrast: "high",
      conversationId: "conv-test-1",
      styles: visualStyles,
    },
    initialPoll: makePollPayload({
      workers: [{ ...WORKER_DB, model: "gpt-5", config_options: worker.config_options }],
      active_worker_id: WORKER_DB.worker_id,
      events: PERMISSION_EVENTS,
      pending_permissions: PENDING_PERMISSIONS,
      next_seq: 7,
    }),
  });
  const frame = harness.frame;
  await expect(frame.locator(".perm-card")).toBeVisible();
  await expect(frame.locator(".msg-card.user")).toBeInViewport({ ratio: 1 });
  await expect(frame.locator(".perm-choice")).toHaveCount(2);
  await expect(frame.locator(".perm-card")).toHaveCSS("border-radius", "16px");
  const overflow = await frame
    .locator(".stream, .perm-card, .perm-options, .perm-actions, .composer-actions")
    .evaluateAll((elements) =>
      elements
        .filter((el) => el.scrollWidth > el.clientWidth || !el.clientHeight)
        .map((el) => el.className),
    );
  expect(overflow).toEqual([]);
  await expect(page).toHaveScreenshot("codex-approval-contrast.png");
  harness.assertHealthy();
});
