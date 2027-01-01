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

test.describe("Telra sidebar composer and pickers", () => {
  test("uses only the worker's advertised choices and preserves unknown model IDs", async ({
    page,
  }) => {
    const worker = {
      ...WORKER_AUTH,
      model: "other/neon",
      config_options: {
        model: [{ value: "fast", name: "Quick <run>" }],
        mode: [{ value: "default", name: "Ask first" }],
      },
    };
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({ workers: [worker], active_worker_id: worker.worker_id }),
    });
    const { frame } = harness;
    const trigger = frame.locator("#modelPickerBtn");
    await expect(trigger).toHaveAccessibleName("other/neon");
    await trigger.click();
    const menu = frame.locator("#modelPopover");
    await expect(menu.getByRole("menuitemradio")).toHaveText(["Quick <run>"]);
    await menu.getByRole("menuitemradio").hover();
    await expect(menu.locator(".effort-flyout.open")).toHaveCount(0);
    await menu.getByRole("menuitemradio").click();
    await frame.locator("#permPickerBtn").click();
    await expect(frame.locator("#permPopover .perm-opt-title")).toHaveText(["Ask first"]);
    await expect.poll(async () => (await harness.getToolCalls("set_worker_config")).length).toBe(1);
    const [call] = await harness.getToolCalls("set_worker_config");
    expect(call?.args.model).toBe("fast");
    expect(call?.args).not.toHaveProperty("thought_level");
    harness.assertHealthy();
  });

  test("offers thinking effort alone when the agent has no model or mode picker", async ({
    page,
  }) => {
    const worker = {
      ...WORKER_AUTH,
      model: "fixed",
      thought_level: "light",
      config_options: {
        thought_level: [
          { value: "light", name: "Brief" },
          { value: "full", name: "Thorough" },
        ],
      },
    };
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({ workers: [worker], active_worker_id: worker.worker_id }),
    });
    const { frame } = harness;
    await expect(frame.locator("#permPickerBtn")).toBeHidden();
    const trigger = frame.locator("#modelPickerBtn");
    await expect(trigger).toHaveAccessibleName("fixed Brief");
    await trigger.click();
    await frame.getByRole("menuitemradio", { name: "Thorough" }).click();
    await expect.poll(async () => (await harness.getToolCalls("set_worker_config")).length).toBe(1);
    const [call] = await harness.getToolCalls("set_worker_config");
    expect(call?.args.thought_level).toBe("full");
    expect(call?.args).not.toHaveProperty("model");
    harness.assertHealthy();
  });

  test("keeps the first and last models reachable in a short pane", async ({ page }) => {
    await page.setViewportSize({ width: 420, height: 500 });
    const model = Array.from({ length: 20 }, (_, i) => ({ value: String(i), name: `Model ${i}` }));
    const worker = {
      ...WORKER_AUTH,
      model: "10",
      config_options: {
        ...WORKER_AUTH.config_options,
        model,
        thought_level: [{ value: "high", name: "High" }],
      },
    };
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({ workers: [worker], active_worker_id: worker.worker_id }),
    });
    const { frame } = harness;
    for (const item of [model[0], model.at(-1)]) {
      await frame.locator("#modelPickerBtn").click();
      const row = frame.getByRole("menuitemradio", { name: item?.name, exact: true });
      await row.scrollIntoViewIfNeeded();
      await expect(row).toBeInViewport({ ratio: 1 });
      await row.hover();
      await expect(frame.locator(".effort-flyout.open")).toBeInViewport({ ratio: 1 });
      await row.click();
    }
    await expect.poll(async () => (await harness.getToolCalls("set_worker_config")).length).toBe(2);
    expect((await harness.getToolCalls("set_worker_config")).map(({ args }) => args.model)).toEqual(
      ["0", "19"],
    );
    harness.assertHealthy();
  });

  test("supports steer and interrupt shortcut without footer summary buttons", async ({ page }) => {
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });

    await expect(harness.frame.locator("#syncContextBtn")).toHaveCount(0);
    await expect(harness.frame.locator("#sendMainBtn")).toHaveCount(0);

    const input = harness.frame.locator("#promptInput");
    await input.fill("Keep the diff minimal");
    await harness.frame.locator("#steerBtn").click();
    await expect(harness.frame.locator("#toast")).toContainText("Steer queued");

    await input.fill("Stop and run tests now");
    await input.press("Meta+Shift+Enter");
    await expect(harness.frame.locator("#toast")).toContainText("Interrupted & sent");

    const steerCalls = await harness.getToolCalls("steer_worker");
    const interruptCalls = await harness.getToolCalls("interrupt_worker");
    expect(steerCalls[0]?.args.prompt).toBe("Keep the diff minimal");
    expect(interruptCalls[0]?.args.prompt).toBe("Stop and run tests now");
    harness.assertHealthy();
  });

  test("opens model/effort and local permission popovers within viewport and saves config", async ({
    page,
  }) => {
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });

    const modelBtn = harness.frame.locator("#modelPickerBtn");
    await modelBtn.click();
    const modelPopover = harness.frame.locator("#modelPopover.open");
    await expect(modelPopover).toBeVisible();
    await expect(modelBtn).toHaveAttribute("aria-expanded", "true");

    // Hover Gemini Neon to open the effort flyout and pick Extra High effort
    await modelPopover.getByRole("menuitemradio", { name: /Gemini Neon/ }).hover();
    const flyout = modelPopover.locator(".effort-flyout.open");
    await expect(flyout).toBeVisible();
    const flyoutBox = await flyout.boundingBox();
    expect(flyoutBox).not.toBeNull();
    if (flyoutBox) {
      expect(flyoutBox.x).toBeGreaterThanOrEqual(0);
      expect(flyoutBox.x + flyoutBox.width).toBeLessThanOrEqual(400);
    }

    await flyout.getByRole("menuitemradio", { name: /Extra High/ }).click();
    await expect(modelPopover).toBeHidden();
    await expect(harness.frame.locator("#toast")).toContainText("Config updated");

    // Open local permissions popover and switch to Request Review (default)
    const permBtn = harness.frame.locator("#permPickerBtn");
    await permBtn.click();
    const permPopover = harness.frame.locator("#permPopover.open");
    await expect(permPopover).toBeVisible();
    const permBox = await permPopover.boundingBox();
    expect(permBox).not.toBeNull();
    if (permBox) {
      expect(permBox.x).toBeGreaterThanOrEqual(0);
      expect(permBox.x + permBox.width).toBeLessThanOrEqual(400);
    }
    await permPopover.getByRole("menuitemradio", { name: /Request Review/ }).click();
    await expect(permPopover).toBeHidden();

    await expect.poll(async () => (await harness.getToolCalls("set_worker_config")).length).toBe(2);
    const cfgCalls = await harness.getToolCalls("set_worker_config");
    expect(cfgCalls[0]?.args).toMatchObject({
      worker_id: WORKER_AUTH.worker_id,
      model: "gemini-neon",
      thought_level: "xhigh",
    });
    expect(cfgCalls[1]?.args).toMatchObject({
      worker_id: WORKER_AUTH.worker_id,
      mode: "default",
    });
    harness.assertHealthy();
  });

  test("clamps effort flyout vertically inside viewport above 440px width", async ({ page }) => {
    await page.setViewportSize({ width: 480, height: 660 });
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });

    await harness.frame.locator("#modelPickerBtn").click();
    const modelPopover = harness.frame.locator("#modelPopover.open");
    await expect(modelPopover).toBeVisible();
    const popBox = await modelPopover.boundingBox();
    expect(popBox).not.toBeNull();

    const flyout = modelPopover.locator(".effort-flyout.open");
    for (const modelName of ["Gemini Neon", "Gemini Carbon", "Gemini Helium", "Gemini Hydrogen"]) {
      await modelPopover.getByRole("menuitemradio", { name: new RegExp(modelName) }).hover();
      await expect(flyout).toBeVisible();
      const flyoutBox = await flyout.boundingBox();
      expect(flyoutBox, `${modelName} flyout bounding box`).not.toBeNull();
      if (flyoutBox && popBox) {
        expect(flyoutBox.x, `${modelName} flyout left`).toBeGreaterThanOrEqual(0);
        expect(flyoutBox.x + flyoutBox.width, `${modelName} flyout right`).toBeLessThanOrEqual(480);
        expect(flyoutBox.y, `${modelName} flyout top`).toBeGreaterThanOrEqual(0);
        expect(flyoutBox.y + flyoutBox.height, `${modelName} flyout bottom`).toBeLessThanOrEqual(
          660,
        );
        expect(
          flyoutBox.y + flyoutBox.height,
          `${modelName} flyout stays above composer controls`,
        ).toBeLessThanOrEqual(popBox.y + popBox.height + 1);
      }
    }

    // Bottom-most row flyout remains clickable to select an effort level
    await flyout.getByRole("menuitemradio", { name: /Extra High/ }).click();
    await expect(modelPopover).toBeHidden();
    await expect.poll(async () => (await harness.getToolCalls("set_worker_config")).length).toBe(1);
    const cfgCalls = await harness.getToolCalls("set_worker_config");
    expect(cfgCalls[0]?.args).toMatchObject({
      worker_id: WORKER_AUTH.worker_id,
      model: "gemini-hydrogen",
      thought_level: "xhigh",
    });

    // Short viewport still keeps the bottom-most row flyout inside viewport bounds
    await page.setViewportSize({ width: 480, height: 260 });
    await harness.frame.locator("#modelPickerBtn").click();
    await expect(modelPopover).toBeVisible();
    await modelPopover.getByRole("menuitemradio", { name: /Gemini Hydrogen/ }).hover();
    await expect(flyout).toBeVisible();
    const shortBox = await flyout.boundingBox();
    expect(shortBox).not.toBeNull();
    if (shortBox) {
      expect(shortBox.y).toBeGreaterThanOrEqual(0);
      expect(shortBox.y + shortBox.height).toBeLessThanOrEqual(260);
    }
    harness.assertHealthy();
  });

  test("filters and routes @mentions via keyboard navigation", async ({ page }) => {
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH, WORKER_UI],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });

    const input = harness.frame.locator("#promptInput");
    await input.fill("@");
    const mentionPopover = harness.frame.locator("#mentionPopover.open");
    await expect(mentionPopover).toBeVisible();
    await expect(mentionPopover.locator(".mention-item")).toHaveCount(2);

    // ArrowDown to @ui-polisher, Enter to insert
    await input.press("ArrowDown");
    await expect(mentionPopover.locator(".mention-item.active")).toContainText("@ui-polisher");
    await input.press("Enter");
    await expect(input).toHaveValue("@ui-polisher ");
    await expect(mentionPopover).toBeHidden();

    await input.fill("@ui-polisher Please check mobile padding");
    await expect(harness.frame.locator("#steerBtn")).toHaveAttribute(
      "aria-label",
      "Steer → @ui-polisher",
    );
    await harness.frame.locator("#steerBtn").click();
    await expect(harness.frame.locator("#toast")).toContainText("Steered @ui-polisher");

    const followUps = await harness.getToolCalls("follow_up_worker");
    expect(followUps[0]?.args).toMatchObject({
      worker_id: WORKER_UI.worker_id,
      prompt: "Please check mobile padding",
      interrupt: false,
    });

    // Leading @main routes to ui/message
    await input.fill("@main Ready for review");
    await expect(harness.frame.locator("#steerBtn")).toHaveAttribute("aria-label", "Send to @main");
    await harness.frame.locator("#steerBtn").click();
    await expect(harness.frame.locator("#toast")).toContainText("Sent to @main");
    const log = await harness.getLog();
    expect(log.some((m) => m.method === "ui/message")).toBe(true);

    // Escape closes mention popover
    await input.fill("@ma");
    await expect(mentionPopover).toBeVisible();
    await input.press("Escape");
    await expect(mentionPopover).toBeHidden();
    harness.assertHealthy();
  });

  test("uses compact model and permission labels on a single row at 400px width", async ({
    page,
  }) => {
    const workers = [WORKER_AUTH, WORKER_DB, WORKER_ERR];
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: (args) => {
        const selected =
          typeof args.worker_id === "string" && workers.some((w) => w.worker_id === args.worker_id)
            ? args.worker_id
            : WORKER_AUTH.worker_id;
        return makePollPayload({
          workers,
          active_worker_id: selected,
          events: AUTH_EVENTS,
          next_seq: 10,
        });
      },
    });

    const assertCompactSingleRow = async (
      expectedModelName: string,
      expectedEffort: string,
      expectedPerm: string,
    ) => {
      const modelBtn = harness.frame.locator("#modelPickerBtn");
      const permBtn = harness.frame.locator("#permPickerBtn");
      await expect(modelBtn.locator(".model-effort")).toHaveText(expectedEffort);
      await expect(modelBtn).toHaveAttribute(
        "aria-label",
        `${expectedModelName} ${expectedEffort}`,
      );
      await expect(permBtn).toHaveAttribute("aria-label", `Local Permissions: ${expectedPerm}`);
      await expect(modelBtn.locator(".model-vendor")).toBeHidden();
      await expect(permBtn.locator(".perm-label-text")).toBeHidden();

      const metrics = await harness.frame.locator(".composer-actions").evaluate((actionsEl) => {
        const mb = actionsEl.querySelector("#modelPickerBtn");
        const pb = actionsEl.querySelector("#permPickerBtn");
        const effort = actionsEl.querySelector("#modelPickerBtn .model-effort");
        const mChev = actionsEl.querySelector("#modelPickerBtn .chevron-down");
        const pChev = actionsEl.querySelector("#permPickerBtn .chevron-down");
        if (!mb || !pb || !effort || !mChev || !pChev) {
          throw new Error("Missing composer trigger elements");
        }
        const actionsRect = actionsEl.getBoundingClientRect();
        const mbRect = mb.getBoundingClientRect();
        const pbRect = pb.getBoundingClientRect();
        const effortRect = effort.getBoundingClientRect();
        const mChevRect = mChev.getBoundingClientRect();
        const pChevRect = pChev.getBoundingClientRect();
        return {
          sameRow: Math.abs(mbRect.top - pbRect.top) < 2,
          modelClipped: mb.scrollWidth > mb.clientWidth,
          permClipped: pb.scrollWidth > pb.clientWidth,
          effortInsideBtn: effortRect.right <= mbRect.right + 1,
          mChevInsideBtn: mChevRect.right <= mbRect.right + 1,
          pChevInsideBtn: pChevRect.right <= pbRect.right + 1,
          modelInsideActions: mbRect.right <= actionsRect.right + 1,
          permInsideActions: pbRect.right <= actionsRect.right + 1,
        };
      });
      expect(metrics).toEqual({
        sameRow: true,
        modelClipped: false,
        permClipped: false,
        effortInsideBtn: true,
        mChevInsideBtn: true,
        pChevInsideBtn: true,
        modelInsideActions: true,
        permInsideActions: true,
      });
      await harness.assertNoHorizontalOverflow();
    };

    await assertCompactSingleRow("Gemini Helium", "High", "Auto");

    await harness.frame
      .locator("#switcher .pill .pill-select", { hasText: WORKER_DB.name })
      .click();
    await assertCompactSingleRow("Gemini Carbon", "Low", "Request Review");

    await harness.frame
      .locator("#switcher .pill .pill-select", { hasText: WORKER_ERR.name })
      .click();
    await assertCompactSingleRow("Gemini Hydrogen", "Extra High", "Accept Edits");

    // Verify dropdown retains full "Gemini ..." model names and clears the composer row
    await harness.frame.locator("#modelPickerBtn").click();
    const modelPopover = harness.frame.locator("#modelPopover.open");
    await expect(modelPopover).toBeVisible();
    await expect(
      modelPopover.getByRole("menuitemradio", { name: /Gemini Hydrogen/ }),
    ).toBeVisible();
    await expect(modelPopover.getByRole("menuitemradio", { name: /Gemini Neon/ })).toBeVisible();
    const popBox = await modelPopover.boundingBox();
    const actionsBox = await harness.frame.locator(".composer-actions").boundingBox();
    expect(popBox).not.toBeNull();
    expect(actionsBox).not.toBeNull();
    if (popBox && actionsBox) {
      expect(popBox.x).toBeGreaterThanOrEqual(0);
      expect(popBox.x + popBox.width).toBeLessThanOrEqual(400);
      expect(popBox.y + popBox.height).toBeLessThanOrEqual(actionsBox.y + 1);
    }

    // Right below the 450px composer content-box breakpoint (496px viewport = 450px content box),
    // compact mode remains active on a single row
    await page.setViewportSize({ width: 496, height: 760 });
    await assertCompactSingleRow("Gemini Hydrogen", "Extra High", "Accept Edits");

    // Right above the breakpoint (500px viewport = 454px content box), full labels reappear
    // and remain on a single unclipped row even for the widest Request Review mode
    await page.setViewportSize({ width: 500, height: 760 });
    await expect(harness.frame.locator("#modelPickerBtn .model-vendor")).toBeVisible();
    await expect(harness.frame.locator("#permPickerBtn .perm-label-text")).toBeVisible();
    await expect(harness.frame.locator("#permPickerBtn .perm-label-text")).toHaveText(
      "Accept Edits",
    );
    const wideMetrics = await harness.frame.locator(".composer-actions").evaluate((actionsEl) => {
      const mb = actionsEl.querySelector("#modelPickerBtn");
      const pb = actionsEl.querySelector("#permPickerBtn");
      if (!mb || !pb) throw new Error("Missing composer trigger elements");
      const mbRect = mb.getBoundingClientRect();
      const pbRect = pb.getBoundingClientRect();
      return {
        sameRow: Math.abs(mbRect.top - pbRect.top) < 2,
        modelClipped: mb.scrollWidth > mb.clientWidth,
        permClipped: pb.scrollWidth > pb.clientWidth,
      };
    });
    expect(wideMetrics).toEqual({
      sameRow: true,
      modelClipped: false,
      permClipped: false,
    });

    harness.assertHealthy();
  });

  test("steps down main conversation width setting for stream and composer", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    const harness = await mountSidebar(page, {
      hostContext: { theme: "dark" },
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });

    const docEl = harness.frame.locator("html");
    const composerWrap = harness.frame.locator(".composer-wrap");
    const composer = harness.frame.locator(".composer");
    const stream = harness.frame.locator("#stream");

    // Fallback: no host width setting -> attribute absent and composer spans full viewport
    await expect(docEl).not.toHaveAttribute("data-conversation-width");
    const fallbackBox = await composerWrap.boundingBox();
    expect(fallbackBox).not.toBeNull();
    if (fallbackBox) expect(Math.round(fallbackBox.width)).toBe(1280);

    const cases: Array<[string, string, number]> = [
      ["fill", "wide", 960],
      ["wide", "default", 720],
      ["default", "narrow", 560],
      ["narrow", "narrow", 560],
    ];
    for (const [mainWidth, expectedAttr, expectedContentWidth] of cases) {
      await harness.sendNotification("ui/notifications/host-context-changed", {
        "com.google.antigravity/conversationWidth": mainWidth,
      });
      await expect(docEl).toHaveAttribute("data-conversation-width", expectedAttr);

      const composerBox = await composer.boundingBox();
      const streamPadding = await stream.evaluate((el) => {
        const cs = getComputedStyle(el);
        return Number.parseFloat(cs.paddingLeft) + Number.parseFloat(cs.paddingRight);
      });
      const streamBox = await stream.boundingBox();
      expect(composerBox).not.toBeNull();
      expect(streamBox).not.toBeNull();
      if (composerBox && streamBox) {
        expect(Math.abs(composerBox.width - expectedContentWidth)).toBeLessThanOrEqual(2);
        expect(
          Math.abs(streamBox.width - streamPadding - expectedContentWidth),
        ).toBeLessThanOrEqual(2);
        // Centered horizontally in 1280px viewport
        expect(Math.abs(composerBox.x + composerBox.width / 2 - 640)).toBeLessThanOrEqual(2);
      }
      await harness.assertNoHorizontalOverflow();
    }

    // Clearing width returns to full-width fallback
    await harness.sendNotification("ui/notifications/host-context-changed", {
      "com.google.antigravity/conversationWidth": null,
    });
    await expect(docEl).not.toHaveAttribute("data-conversation-width");
    const restoredBox = await composerWrap.boundingBox();
    expect(restoredBox).not.toBeNull();
    if (restoredBox) expect(Math.round(restoredBox.width)).toBe(1280);

    harness.assertHealthy();
  });
});
