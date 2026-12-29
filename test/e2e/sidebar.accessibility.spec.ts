import { expect, test } from "@playwright/test";
import {
  AUTH_EVENTS,
  makePollPayload,
  PENDING_PERMISSIONS,
  PERMISSION_EVENTS,
  WORKER_AUTH,
  WORKER_DB,
  WORKER_UI,
} from "./fixtures.ts";
import { mountSidebar } from "./host.ts";

const authPoll = () =>
  makePollPayload({
    workers: [WORKER_AUTH],
    active_worker_id: WORKER_AUTH.worker_id,
    events: AUTH_EVENTS,
    next_seq: 10,
  });

const SECOND_PERMISSION = {
  request_id: "perm-req-2",
  tool_call_id: "tc-db-exec-2",
  title: "Run shell command: npm run db:seed",
  options: PENDING_PERMISSIONS[0]?.options,
};

const permissionPoll = (pending = PENDING_PERMISSIONS) =>
  makePollPayload({
    workers: [WORKER_DB],
    active_worker_id: WORKER_DB.worker_id,
    events: PERMISSION_EVENTS,
    next_seq: 7,
    pending_permissions: pending,
  });

test.describe("Telra sidebar accessibility", () => {
  test("announces each permission request once, with what it asks for", async ({ page }) => {
    let pending: typeof PENDING_PERMISSIONS = [];
    const harness = await mountSidebar(page, { initialPoll: () => permissionPoll(pending) });
    const announcer = harness.frame.getByRole("alert").and(harness.frame.locator("#announcer"));
    await expect(announcer).toBeEmpty();
    await announcer.evaluate((node) => {
      const log: string[] = [];
      new MutationObserver(() => {
        if (node.textContent) log.push(node.textContent);
      }).observe(node, { childList: true, characterData: true, subtree: true });
      (window as unknown as { __announced: string[] }).__announced = log;
    });
    const announced = () =>
      announcer.evaluate(() => (window as unknown as { __announced: string[] }).__announced);

    pending = PENDING_PERMISSIONS;
    await expect(announcer).toContainText("db-migrator needs permission");
    await expect(announcer).toContainText("npm run db:migrate -- --dry-run --env=staging");

    const polls = (await harness.getToolCalls("poll_events")).length;
    await harness.waitForPollCount(polls + 2);
    expect(await announced()).toHaveLength(1);

    pending = [...PENDING_PERMISSIONS, SECOND_PERMISSION];
    await expect(announcer).toContainText("npm run db:seed");
    await expect(announcer).not.toContainText("db:migrate");
    expect(await announced()).toHaveLength(2);
    harness.assertHealthy();
  });

  test("does not announce a request again under another worker after a tab switch", async ({
    page,
  }) => {
    const harness = await mountSidebar(page, {
      initialPoll: (args) => {
        const onUi = args.worker_id === WORKER_UI.worker_id;
        return makePollPayload({
          workers: [WORKER_DB, WORKER_UI],
          active_worker_id: onUi ? WORKER_UI.worker_id : WORKER_DB.worker_id,
          pending_permissions: onUi ? [] : PENDING_PERMISSIONS,
        });
      },
    });
    const announcer = harness.frame.locator("#announcer");
    await expect(announcer).toContainText("db-migrator needs permission");

    await harness.frame.getByText("ui-polisher").click();
    await expect(harness.frame.locator(".perm-card")).toHaveCount(0);
    await harness.frame.getByText("db-migrator").first().click();
    await expect(harness.frame.locator(".perm-card")).toHaveCount(1);
    await expect(announcer).not.toContainText("ui-polisher");
    harness.assertHealthy();
  });

  test("keeps the chosen decision when the selected tab is clicked again", async ({ page }) => {
    const harness = await mountSidebar(page, { initialPoll: permissionPoll() });
    const card = harness.frame.getByRole("article", { name: /db:migrate/ });
    await card.getByRole("radio").nth(1).click();

    const polls = (await harness.getToolCalls("poll_events")).length;
    await harness.frame.getByText("db-migrator").first().click();
    await harness.waitForPollCount(polls + 2);
    await card.getByRole("button", { name: "Submit" }).click();

    await expect
      .poll(async () => (await harness.getToolCalls("resolve_permission")).length)
      .toBe(1);
    const [call] = await harness.getToolCalls("resolve_permission");
    expect(call?.args.decision).toBe("reject_once");
    harness.assertHealthy();
  });

  test("ties permission buttons to their request", async ({ page }) => {
    const harness = await mountSidebar(page, {
      initialPoll: permissionPoll([...PENDING_PERMISSIONS, SECOND_PERMISSION]),
    });
    for (const command of [/db:migrate/, /db:seed/]) {
      const card = harness.frame.getByRole("article", { name: command });
      await expect(card).toHaveCount(1);
      for (const name of ["Skip", "Submit"]) {
        await expect(card.getByRole("button", { name })).toHaveAccessibleDescription(command);
      }
      for (const radio of await card.getByRole("radio").all()) {
        await expect(radio).toHaveAccessibleDescription(command);
      }
    }
    harness.assertHealthy();
  });

  test("announces toasts and keeps errors until dismissed", async ({ page }) => {
    let fail = true;
    const harness = await mountSidebar(page, {
      initialPoll: authPoll(),
      onToolCall: (name) =>
        name === "steer_worker" && fail
          ? { isError: true, content: [{ type: "text", text: "Steer rejected: worker busy" }] }
          : undefined,
    });
    const toast = harness.frame.getByRole("status").and(harness.frame.locator("#toast"));
    const notice = harness.frame.locator("#errorNotice");
    const input = harness.frame.getByRole("textbox", { name: "Prompt" });
    await expect(notice).toBeHidden();

    await input.fill("Keep going");
    await input.press("Enter");
    await expect(toast).toHaveText("Steer rejected: worker busy");
    await expect(notice).toContainText("Steer rejected: worker busy");

    fail = false;
    await input.press("Enter");
    await expect(toast).toHaveText("Steer queued");
    await expect(notice).toContainText("Steer rejected: worker busy");

    await notice.getByRole("button", { name: "Dismiss error" }).press("Enter");
    await expect(notice).toBeHidden();
    await expect(input).toBeFocused();
    harness.assertHealthy();
  });

  test("keeps the prompt box name when the placeholder changes", async ({ page }) => {
    const harness = await mountSidebar(page, { initialPoll: permissionPoll() });
    const input = harness.frame.getByRole("textbox", { name: "Prompt" });
    await expect(input).toHaveAttribute("placeholder", /Permission open/);
    await input.fill("@main hello");
    await expect(input).toHaveAttribute("placeholder", /main chat/);
    await expect(input).toHaveAccessibleName("Prompt");
    harness.assertHealthy();
  });

  test("operates the permission mode menu with the keyboard", async ({ page }) => {
    const harness = await mountSidebar(page, { initialPoll: authPoll() });
    const button = harness.frame.locator("#permPickerBtn");
    const menu = harness.frame.getByRole("menu", { name: "Local Permissions" });
    const items = menu.getByRole("menuitemradio");

    await button.press("Enter");
    await expect(items).toHaveCount(4);
    await expect(menu.getByRole("menuitemradio", { checked: true })).toBeFocused();
    await page.keyboard.press("Home");
    await expect(items.first()).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(items.last()).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(items.first()).toBeFocused();
    await page.keyboard.press("End");
    await expect(items.last()).toBeFocused();

    const polls = (await harness.getToolCalls("poll_events")).length;
    await harness.waitForPollCount(polls + 2);
    await expect(items.last()).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(button).toBeFocused();

    await button.press("ArrowDown");
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter");
    await expect(menu).toBeHidden();
    await expect(button).toBeFocused();
    await expect.poll(async () => (await harness.getToolCalls("set_worker_config")).length).toBe(1);

    await button.press("ArrowUp");
    await expect(items.last()).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(menu).toBeHidden();
    harness.assertHealthy();
  });

  test("operates the model menu and effort submenu with the keyboard", async ({ page }) => {
    const harness = await mountSidebar(page, { initialPoll: authPoll() });
    const button = harness.frame.locator("#modelPickerBtn");
    const menu = harness.frame.getByRole("menu", { name: "Model selector" });
    const efforts = harness.frame.getByRole("menu", { name: /Thinking effort/ });

    await button.press("Enter");
    const checked = menu.getByRole("menuitemradio", { name: /Gemini Helium/ });
    await expect(checked).toBeFocused();
    await expect(checked).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Home");
    const first = menu.getByRole("menuitemradio").first();
    await expect(first).toBeFocused();
    await expect(first).toHaveAttribute("aria-expanded", "true");

    await page.keyboard.press("ArrowRight");
    await expect(efforts.getByRole("menuitemradio").first()).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(efforts.getByRole("menuitemradio").nth(1)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(efforts).toBeHidden();
    await expect(first).toBeFocused();
    await expect(first).toHaveAttribute("aria-expanded", "false");

    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowLeft");
    await expect(first).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(button).toBeFocused();

    await button.press("Enter");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    await expect(menu).toBeHidden();
    await expect(button).toBeFocused();
    await expect.poll(async () => (await harness.getToolCalls("set_worker_config")).length).toBe(1);
    harness.assertHealthy();
  });
});
