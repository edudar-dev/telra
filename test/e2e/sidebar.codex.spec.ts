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
  mode: "default" as const,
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

const approval = {
  host: "codex" as const,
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
};

test("Codex approval in a narrow, high contrast panel", async ({ page }) => {
  await page.setViewportSize({ width: 300, height: 800 });
  const harness = await mountSidebar(page, approval);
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

test("forced colors distinguish the selected choice after focus moves", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  const harness = await mountSidebar(page, approval);
  const choices = harness.frame.locator(".perm-choice");
  for (const index of [1, 0]) {
    await choices.nth(index).focus();
    await page.keyboard.press("Space");
    await harness.frame.locator(".perm-submit-btn").focus();
    await expect(choices.nth(index)).toHaveAttribute("aria-checked", "true");
    const borders = await choices.evaluateAll((elements) =>
      elements.map((el) => getComputedStyle(el).borderColor),
    );
    expect(borders[0]).not.toEqual(borders[1]);
  }
  harness.assertHealthy();
});

for (const source of ["host", "browser"]) {
  test(`composer focus stays visible with ${source} contrast`, async ({ page }) => {
    if (source === "browser") await page.emulateMedia({ contrast: "more" });
    const harness = await mountSidebar(page, {
      host: "codex",
      hostContext: { theme: "dark", contrast: source === "host" ? "high" : "normal" },
      initialPoll: makePollPayload({ workers: [worker], active_worker_id: worker.worker_id }),
    });
    const composer = harness.frame.locator(".composer");
    await expect(composer).toHaveCSS("outline-style", "none");
    await harness.frame.locator("#promptInput").focus();
    await expect(composer).toHaveCSS("outline-style", "solid");
    harness.assertHealthy();
  });
}

test("the last frame of an approval notice closes the entire stream gap", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const pending = PENDING_PERMISSIONS[0];
  if (!pending) throw new Error("Missing approval fixture");
  const harness = await mountSidebar(page, {
    ...approval,
    initialPoll: {
      ...approval.initialPoll,
      pending_permissions: [pending, { ...pending, request_id: "second", tool_call_id: "second" }],
    },
  });
  await harness.frame.locator(".perm-submit-btn").first().click();
  const notice = harness.frame.locator(".perm-notice");
  await expect(notice).toBeVisible();
  const remaining = await notice.evaluate((el) => {
    const animation = el.getAnimations()[0];
    if (!animation?.effect || !el.parentElement) throw new Error("Missing notice animation");
    animation.pause();
    animation.currentTime = animation.effect.getComputedTiming().endTime ?? null;
    return (
      parseFloat(getComputedStyle(el).marginTop) +
      parseFloat(getComputedStyle(el.parentElement).rowGap)
    );
  });
  expect(remaining).toBe(0);
  harness.assertHealthy();
});
