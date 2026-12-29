import { expect, test } from "@playwright/test";
import {
  AUTH_EVENTS,
  makePollPayload,
  PENDING_PERMISSIONS,
  PERMISSION_EVENTS,
  WORKER_AUTH,
  WORKER_DB,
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
});
