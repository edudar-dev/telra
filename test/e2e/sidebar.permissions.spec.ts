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

test.describe("Telra sidebar permissions", () => {
  test("handles permission Allow/Deny and Deny & Steer flow", async ({ page }) => {
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [WORKER_DB],
        active_worker_id: WORKER_DB.worker_id,
        events: PERMISSION_EVENTS,
        pending_permissions: PENDING_PERMISSIONS,
        next_seq: 7,
      }),
    });

    await expect(harness.frame.locator(".perm-card")).toBeVisible();
    await expect(harness.frame.locator(".perm-card")).toHaveAttribute(
      "aria-labelledby",
      "perm-title-0 perm-detail-0",
    );
    await expect(harness.frame.locator(".perm-card .perm-title")).toHaveText("Allow command?");
    await expect(harness.frame.locator(".perm-card .perm-detail")).toHaveText(
      "npm run db:migrate -- --dry-run --env=staging",
    );
    const choices = harness.frame.locator(".perm-card .perm-choice");
    await expect(choices).toHaveCount(2);
    await expect(choices.nth(0)).toHaveAttribute("aria-checked", "true");
    await expect(choices.nth(1)).toHaveAttribute("aria-checked", "false");
    const footerBtns = harness.frame.locator(".perm-card .perm-actions button");
    await expect(footerBtns).toHaveText(["Skip", "Submit"]);

    await choices.nth(0).focus();
    await page.keyboard.press("ArrowDown");
    await expect(choices.nth(1)).toBeFocused();
    await expect(choices.nth(1)).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("ArrowUp");
    await expect(choices.nth(0)).toBeFocused();
    await expect(choices.nth(0)).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Tab");
    await expect(footerBtns.nth(0)).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(footerBtns.nth(1)).toBeFocused();

    await expect(harness.frame.locator("#steerBtn")).toHaveAttribute("aria-label", "Deny & Steer");
    await expect(harness.frame.locator("#steerBtn")).toHaveClass(/btn-warn/);

    // Default choice (1: Yes, allow this time) -> Submit sends allow_once
    await harness.frame.locator(".perm-card .perm-submit-btn").click();
    await expect(harness.frame.locator("#toast")).toContainText("Allowed this time");
    await expect
      .poll(async () => (await harness.getToolCalls("resolve_permission")).length)
      .toBe(1);

    // Select row 2 (No) -> Submit sends reject_once
    await choices.nth(1).click();
    await expect(choices.nth(1)).toHaveAttribute("aria-checked", "true");
    await harness.frame.locator(".perm-card .perm-submit-btn").click();
    await expect(harness.frame.locator("#toast")).toContainText("Rejected");
    await expect
      .poll(async () => (await harness.getToolCalls("resolve_permission")).length)
      .toBe(2);

    // Skip sends cancel
    await harness.frame.locator(".perm-card .perm-skip-btn").click();
    await expect(harness.frame.locator("#toast")).toContainText("Skipped");
    await expect
      .poll(async () => (await harness.getToolCalls("resolve_permission")).length)
      .toBe(3);

    const permCalls = await harness.getToolCalls("resolve_permission");
    expect(permCalls[0]?.args).toMatchObject({
      worker_id: WORKER_DB.worker_id,
      request_id: "perm-req-1",
      decision: "allow_once",
    });
    expect(permCalls[1]?.args).toMatchObject({
      worker_id: WORKER_DB.worker_id,
      request_id: "perm-req-1",
      decision: "reject_once",
    });
    expect(permCalls[2]?.args).toMatchObject({
      worker_id: WORKER_DB.worker_id,
      request_id: "perm-req-1",
      decision: "cancel",
    });

    // Submitting a prompt while permission is open passes deny_pending_and_steer: true
    await harness.frame.locator("#promptInput").fill("Skip dry-run and print SQL instead");
    await harness.frame.locator("#promptInput").press("Enter");
    await expect(harness.frame.locator("#toast")).toContainText("Denied & steered");
    const steerCalls = await harness.getToolCalls("steer_worker");
    expect(steerCalls[0]?.args).toMatchObject({
      worker_id: WORKER_DB.worker_id,
      prompt: "Skip dry-run and print SQL instead",
      deny_pending_and_steer: true,
    });
    harness.assertHealthy();
  });

  test("renders always-allow choice only when backend offers allow_always", async ({ page }) => {
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [WORKER_DB],
        active_worker_id: WORKER_DB.worker_id,
        events: PERMISSION_EVENTS,
        pending_permissions: [
          {
            request_id: "perm-always-1",
            tool_call_id: "tc-always-1",
            title: "Run shell command: npm test",
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow" },
              { optionId: "allow_always", kind: "allow_always", name: "Always allow" },
              { optionId: "reject_once", kind: "reject_once", name: "Deny" },
            ],
          },
        ],
        next_seq: 7,
      }),
    });

    const choices = harness.frame.locator(".perm-card .perm-choice");
    await expect(choices).toHaveCount(3);
    await expect(choices.nth(1)).toContainText("Yes, and always allow 'npm'");
    await choices.nth(0).focus();
    await page.keyboard.press("Control+2");
    await page.keyboard.press("Meta+Enter");
    await expect(choices.nth(0)).toHaveAttribute("aria-checked", "true");
    expect(await harness.getToolCalls("resolve_permission")).toHaveLength(0);

    await page.keyboard.press("2");
    await expect(choices.nth(1)).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await harness.getToolCalls("resolve_permission")).length)
      .toBe(1);
    const permCalls = await harness.getToolCalls("resolve_permission");
    expect(permCalls[0]?.args).toMatchObject({
      worker_id: WORKER_DB.worker_id,
      request_id: "perm-always-1",
      decision: "allow_always",
    });
    harness.assertHealthy();
  });

  test("does not offer one-time allow or default to permanent grant when only allow_always is offered", async ({
    page,
  }) => {
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [WORKER_DB],
        active_worker_id: WORKER_DB.worker_id,
        events: PERMISSION_EVENTS,
        pending_permissions: [
          {
            request_id: "perm-only-always-1",
            tool_call_id: "tc-only-always-1",
            title: "Write production config",
            options: [
              { optionId: "perm_forever", kind: "allow_always", name: "Allow" },
              { optionId: "reject_id", kind: "reject_once", name: "Deny" },
            ],
          },
        ],
        next_seq: 7,
      }),
    });

    const choices = harness.frame.locator(".perm-card .perm-choice");
    await expect(choices).toHaveCount(2);
    await expect(choices.nth(0)).toContainText("Yes, and always allow");
    await expect(choices.nth(0)).toHaveAttribute("data-perm-permanent", "true");
    await expect(choices.nth(0)).toHaveAttribute("aria-checked", "false");
    await expect(choices.nth(1)).toContainText("No");
    await expect(choices.nth(1)).toHaveAttribute("aria-checked", "true");

    await choices.nth(0).click();
    await harness.frame.locator(".perm-card .perm-submit-btn").click();
    await expect
      .poll(async () => (await harness.getToolCalls("resolve_permission")).length)
      .toBe(1);
    const permCalls = await harness.getToolCalls("resolve_permission");
    expect(permCalls[0]?.args).toMatchObject({
      worker_id: WORKER_DB.worker_id,
      request_id: "perm-only-always-1",
      decision: "perm_forever",
    });
    harness.assertHealthy();
  });

  test("shows cancel-only empty state when permission request offers no options", async ({
    page,
  }) => {
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [WORKER_DB],
        active_worker_id: WORKER_DB.worker_id,
        events: PERMISSION_EVENTS,
        pending_permissions: [
          {
            request_id: "perm-empty-1",
            tool_call_id: "tc-empty-1",
            title: "Run shell command: npm test",
            options: [],
          },
        ],
        next_seq: 7,
      }),
    });

    await expect(harness.frame.locator(".perm-card")).toBeVisible();
    await expect(harness.frame.locator(".perm-card .perm-choice")).toHaveCount(0);
    await expect(harness.frame.locator(".perm-card .perm-submit-btn")).toHaveCount(0);
    await expect(harness.frame.locator(".perm-card .perm-empty")).toContainText(
      "No options were offered",
    );
    await harness.frame.locator(".perm-card .perm-skip-btn").click();
    await expect
      .poll(async () => (await harness.getToolCalls("resolve_permission")).length)
      .toBe(1);
    const permCalls = await harness.getToolCalls("resolve_permission");
    expect(permCalls[0]?.args).toMatchObject({
      worker_id: WORKER_DB.worker_id,
      request_id: "perm-empty-1",
      decision: "cancel",
    });
    harness.assertHealthy();
  });

  test("scopes permission choice selection per worker when request IDs collide", async ({
    page,
  }) => {
    const sharedPerm = {
      request_id: "1",
      tool_call_id: "tc-shared-1",
      title: "Run shell command: npm test",
      options: [
        { optionId: "allow_once", kind: "allow_once", name: "Allow" },
        { optionId: "reject_once", kind: "reject_once", name: "Deny" },
      ],
    };
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [WORKER_DB, WORKER_AUTH],
        active_worker_id: WORKER_DB.worker_id,
        events: PERMISSION_EVENTS,
        pending_permissions: [sharedPerm],
        next_seq: 7,
      }),
    });

    const choices = harness.frame.locator(".perm-card .perm-choice");
    await choices.nth(1).click();
    await expect(choices.nth(1)).toHaveAttribute("aria-checked", "true");

    await harness.setPollHandler(() =>
      makePollPayload({
        workers: [WORKER_DB, WORKER_AUTH],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        pending_permissions: [sharedPerm],
        next_seq: 10,
      }),
    );
    await harness.frame.locator("#switcher .pill").nth(1).click();
    await expect(harness.frame.locator("#switcher .pill").nth(1)).toHaveClass(/active/);
    await expect(harness.frame.locator(".perm-card .perm-choice").nth(0)).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(harness.frame.locator(".perm-card .perm-choice").nth(1)).toHaveAttribute(
      "aria-checked",
      "false",
    );
    harness.assertHealthy();
  });

  test("keeps a permission choice after switching to another worker and back", async ({ page }) => {
    const pollFor = (pending: typeof PENDING_PERMISSIONS) => (args: Record<string, unknown>) =>
      args.worker_id === WORKER_AUTH.worker_id
        ? makePollPayload({
            workers: [WORKER_DB, WORKER_AUTH],
            active_worker_id: WORKER_AUTH.worker_id,
            events: AUTH_EVENTS,
            next_seq: 10,
          })
        : makePollPayload({
            workers: [WORKER_DB, WORKER_AUTH],
            active_worker_id: WORKER_DB.worker_id,
            events: PERMISSION_EVENTS,
            pending_permissions: pending,
            next_seq: 7,
          });
    const harness = await mountSidebar(page, { initialPoll: pollFor(PENDING_PERMISSIONS) });
    const pills = harness.frame.locator("#switcher .pill");
    const choices = harness.frame.locator(".perm-card .perm-choice");

    await choices.nth(1).click();
    await pills.nth(1).click();
    await expect(harness.frame.locator(".perm-card")).toHaveCount(0);
    await pills.nth(0).click();

    await expect(choices.nth(1)).toHaveAttribute("aria-checked", "true");
    await harness.frame.locator(".perm-card .perm-submit-btn").click();
    await expect
      .poll(async () => (await harness.getToolCalls("resolve_permission")).length)
      .toBe(1);
    const permCalls = await harness.getToolCalls("resolve_permission");
    expect(permCalls[0]?.args).toMatchObject({ decision: "reject_once" });

    // A new request that reuses the id while the user is away starts from the default.
    await pills.nth(1).click();
    await expect(harness.frame.locator(".perm-card")).toHaveCount(0);
    await harness.setPollHandler(
      pollFor(PENDING_PERMISSIONS.map((p) => ({ ...p, tool_call_id: "tc-db-exec-again" }))),
    );
    await pills.nth(0).click();
    await expect(choices.nth(0)).toHaveAttribute("aria-checked", "true");
    harness.assertHealthy();
  });

  test("wraps long permission commands without horizontal overflow at narrow width", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const longCommand =
      "curl -fsSL https://example.com/api/v2/deployments/staging-eu-west-1/artifacts/build-20261228-abcdef1234567890.tar.gz --output /tmp/release.tar.gz";
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [WORKER_DB],
        active_worker_id: WORKER_DB.worker_id,
        events: PERMISSION_EVENTS,
        pending_permissions: [
          {
            request_id: "perm-long-1",
            tool_call_id: "tc-long-1",
            title: `Run shell command: ${longCommand}`,
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow" },
              { optionId: "reject_once", kind: "reject_once", name: "Deny" },
            ],
          },
        ],
        next_seq: 7,
      }),
    });

    const card = harness.frame.locator(".perm-card");
    await expect(card).toBeVisible();
    await expect(harness.frame.locator(".perm-card .perm-detail")).toHaveText(longCommand);
    const geometry = await card.evaluate((el) => {
      const detail = el.querySelector(".perm-detail");
      const cardRect = el.getBoundingClientRect();
      const detailRect = detail ? detail.getBoundingClientRect() : cardRect;
      const buttons = Array.from(el.querySelectorAll(".perm-actions button")).map((b) => {
        const r = b.getBoundingClientRect();
        return { text: b.textContent, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      });
      return {
        cardWidth: cardRect.width,
        detailOverflow: detail ? detail.scrollWidth > detail.clientWidth + 1 : false,
        detailInsideCard: detailRect.right <= cardRect.right + 1,
        buttons,
        cardRight: cardRect.right,
        cardBottom: cardRect.bottom,
      };
    });
    expect(geometry.detailOverflow).toBe(false);
    expect(geometry.detailInsideCard).toBe(true);
    expect(geometry.buttons).toHaveLength(2);
    expect(geometry.buttons[0]?.right ?? 0).toBeLessThanOrEqual(geometry.buttons[1]?.left ?? 0);
    expect(geometry.buttons[1]?.right ?? 0).toBeLessThanOrEqual(geometry.cardRight + 1);
    expect(geometry.buttons[1]?.bottom ?? 0).toBeLessThanOrEqual(geometry.cardBottom + 1);
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  const WORKER_RULE_OPTIONS = [
    { optionId: "allow_once", kind: "allow_once", name: "Allow" },
    { optionId: "reject_once", kind: "reject_once", name: "Deny" },
  ];
  const SHORT_PANE_HEIGHT = 520;
  // Scrolling rounds to whole pixels, which can leave a fraction of one hidden.
  const MOSTLY_VISIBLE = 0.95;
  const TEST_COMMAND = "npm test -- --grep 'fix (part 1)' --bail";

  test("offers to trust the worker with a command that can be shortened", async ({ page }) => {
    const poll = {
      workers: [WORKER_DB],
      active_worker_id: WORKER_DB.worker_id,
      events: PERMISSION_EVENTS,
      pending_permissions: [
        {
          request_id: "perm-rule-1",
          tool_call_id: "tc-rule-1",
          title: `Run shell command: ${TEST_COMMAND}`,
          options: WORKER_RULE_OPTIONS,
          worker_rule: { kind: "command" as const, command: TEST_COMMAND },
        },
      ],
      next_seq: 7,
    };
    await page.setViewportSize({ width: 380, height: SHORT_PANE_HEIGHT });
    const harness = await mountSidebar(page, { initialPoll: makePollPayload(poll) });

    const card = harness.frame.locator(".perm-card");
    const choices = card.locator(".perm-choice");
    const rule = card.locator(".perm-rule-input");
    const hint = card.locator(".perm-rule-hint");
    await expect(choices).toHaveCount(3);
    await expect(choices.nth(0)).toHaveAttribute("aria-checked", "true");
    await expect(choices.nth(1)).toContainText("Yes, always allow for this worker");
    await expect(rule).toBeHidden();

    await choices.nth(1).click();
    await expect(rule).toHaveValue(TEST_COMMAND);
    // The field adds height to a card that was already at the bottom of the stream.
    await expect(card.locator(".perm-submit-btn")).toBeInViewport({ ratio: MOSTLY_VISIBLE });
    await expect(hint).toContainText("Only this exact command");
    await rule.fill("npm lint");
    await expect(hint).toContainText("Not the start of the command");
    for (const cut of ["npm test -- --grep 'fix", "npm test -- --grep 'fix (part 1)'"]) {
      await rule.fill(cut);
      await expect(hint).toContainText("Cannot be cut here");
    }
    await rule.fill("npm test");
    await expect(hint).toContainText("Any command starting with this");

    // The edit outlives a re-render.
    const late = { seq: 4, ts: "", type: "error" as const, text: "Late event" };
    harness.setPollHandler(() =>
      makePollPayload({ ...poll, events: [...PERMISSION_EVENTS, late] }),
    );
    await expect(harness.frame.locator(".msg-card.error")).toBeVisible();
    await expect(rule).toHaveValue("npm test");
    await expect(rule).toBeFocused();

    await rule.press("Enter");
    await expect(harness.frame.locator("#toast")).toContainText("Always allowed for this worker");
    const calls = await harness.getToolCalls("resolve_permission");
    expect(calls.map((c) => c.args)).toMatchObject([
      { request_id: "perm-rule-1", decision: "allow_worker", rule_command: "npm test" },
    ]);
    harness.assertHealthy();
  });

  test("names the tool it would trust, with nothing to edit", async ({ page }) => {
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [WORKER_DB],
        active_worker_id: WORKER_DB.worker_id,
        events: PERMISSION_EVENTS,
        pending_permissions: [
          {
            request_id: "perm-rule-2",
            tool_call_id: "tc-rule-2",
            title: "MCP Tool get_issue",
            options: WORKER_RULE_OPTIONS,
            worker_rule: { kind: "tool", server: "github", tool: "get_issue" },
          },
        ],
        next_seq: 7,
      }),
    });

    const card = harness.frame.locator(".perm-card");
    const choice = card.locator(".perm-choice").nth(1);
    await expect(choice).toContainText("Yes, always allow github/get_issue for this worker");
    await choice.click();
    await expect(card.locator(".perm-rule-input")).toHaveCount(0);
    await card.locator(".perm-submit-btn").click();
    await expect
      .poll(async () => (await harness.getToolCalls("resolve_permission")).length)
      .toBe(1);
    const [call] = await harness.getToolCalls("resolve_permission");
    expect(call?.args).toMatchObject({ decision: "allow_worker" });
    expect(call?.args).not.toHaveProperty("rule_command");
    harness.assertHealthy();
  });

  test("records what a rule approved in the stream", async ({ page }) => {
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [WORKER_DB],
        active_worker_id: WORKER_DB.worker_id,
        events: [
          ...PERMISSION_EVENTS,
          {
            seq: 4,
            ts: PERMISSION_EVENTS[2]?.ts ?? "",
            type: "permission_resolved",
            title: "npm test --watch",
            status: "auto_approved_by_rule",
          },
        ],
        next_seq: 5,
      }),
    });

    await expect(harness.frame.locator(".auto-approval")).toHaveText(
      "Auto-approved npm test --watch",
    );
    harness.assertHealthy();
  });
});
