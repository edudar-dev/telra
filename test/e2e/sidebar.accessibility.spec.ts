import { expect, test } from "@playwright/test";
import { makePollPayload, PENDING_PERMISSIONS, PERMISSION_EVENTS, WORKER_DB } from "./fixtures.ts";
import { mountSidebar } from "./host.ts";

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
