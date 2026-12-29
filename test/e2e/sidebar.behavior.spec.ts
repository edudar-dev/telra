import { expect, test } from "@playwright/test";
import {
  AUTH_EVENTS,
  ERROR_EVENTS,
  FIXED_NOW_MS,
  type MockEvent,
  MULTI_CONVERSATIONS,
  makePollPayload,
  PENDING_PERMISSIONS,
  PERMISSION_EVENTS,
  SOLE_CONVERSATION,
  THEME_PRESETS,
  WORKER_AUTH,
  WORKER_DB,
  WORKER_ERR,
  WORKER_UI,
} from "./fixtures.ts";
import { mountSidebar } from "./host.ts";

test.describe("Telra sidebar behavior", () => {
  test("shows empty state when scoped conversation has no workers", async ({ page }) => {
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({ conversation_id: "conv-empty", workers: [] }),
    });

    await expect(harness.frame.locator("#stream .empty")).toContainText(
      "No workers in this conversation yet",
    );
    await expect(harness.frame.locator("#configBar")).toBeHidden();
    await expect(harness.frame.locator("#closeWorkerBtn")).toHaveCount(0);
    await expect(harness.frame.locator("#switchConvBtn")).toBeHidden();
    await expect(harness.frame.locator("#composerWrap")).toBeHidden();
    await expect(harness.frame.locator("#promptInput")).toBeHidden();
    await expect(harness.frame.locator("#promptInput")).toBeDisabled();
    await expect(harness.frame.locator("#steerBtn")).toBeDisabled();
    await expect(harness.frame.locator("#interruptBtn")).toBeDisabled();
    await page.keyboard.press("Tab");
    await expect(harness.frame.locator("#promptInput")).not.toBeFocused();
    await expect(harness.frame.locator("#footerStatus")).toHaveCount(0);
    await expect(harness.frame.locator("footer.footer")).toHaveCount(0);
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  test("hides composer and closes mention popover when the last worker is closed", async ({
    page,
  }) => {
    let closed = false;
    const harness = await mountSidebar(page, {
      initialPoll: () =>
        makePollPayload({
          conversation_id: "conv-closing",
          workers: closed ? [] : [WORKER_AUTH],
          active_worker_id: closed ? null : WORKER_AUTH.worker_id,
          events: closed ? [] : AUTH_EVENTS,
          next_seq: closed ? 0 : 10,
        }),
      onToolCall: (name, args) => {
        if (name === "close_worker" && args.worker_id === WORKER_AUTH.worker_id) {
          closed = true;
          return { structuredContent: { worker_id: args.worker_id, status: "closed" } };
        }
        return undefined;
      },
    });

    const composerWrap = harness.frame.locator("#composerWrap");
    const promptInput = harness.frame.locator("#promptInput");
    const mentionPopover = harness.frame.locator("#mentionPopover");

    await expect(harness.frame.locator("#switcher .pill")).toContainText("auth-auditor");
    await expect(composerWrap).toBeVisible();
    await expect(promptInput).toBeEnabled();

    await promptInput.fill("@");
    await expect(mentionPopover).toHaveClass(/open/);

    const pollsBeforeClose = (await harness.getToolCalls("poll_events")).length;
    await harness.frame.locator("#switcher .pill .pill-close").click();
    await expect(harness.frame.locator("#toast")).toContainText("Worker closed");
    await expect(harness.frame.locator("#stream .empty")).toContainText(
      "No workers in this conversation yet",
    );
    await expect(harness.frame.locator("#switcher .pill")).toHaveCount(0);
    await expect(composerWrap).toBeHidden();
    await expect(promptInput).toBeHidden();
    await expect(promptInput).toBeDisabled();
    await expect(harness.frame.locator("#steerBtn")).toBeDisabled();
    await expect(harness.frame.locator("#interruptBtn")).toBeDisabled();
    await expect(mentionPopover).not.toHaveClass(/open/);

    await page.keyboard.press("Tab");
    await expect(promptInput).not.toBeFocused();

    // Wait for the post-close poll to settle and update the mock handler before respawning
    await harness.waitForPollCount(pollsBeforeClose + 1);
    const respawnedPayload = makePollPayload({
      conversation_id: "conv-closing",
      workers: [WORKER_DB],
      active_worker_id: WORKER_DB.worker_id,
      events: PERMISSION_EVENTS,
      next_seq: 7,
    });
    harness.setPollHandler(respawnedPayload);
    await harness.sendNotification("ui/notifications/tool-result", {
      structuredContent: respawnedPayload,
    });
    await expect(harness.frame.locator("#switcher .pill")).toContainText("db-migrator");
    await expect(composerWrap).toBeVisible();
    await expect(promptInput).toBeEnabled();
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  test("waits on unscoped launch with sole conversation and binds on host tool-input", async ({
    page,
  }) => {
    const harness = await mountSidebar(page, {
      initialPoll: (args) => {
        if (args.conversation_id === "conv-sole-99") {
          return makePollPayload({
            conversation_id: "conv-sole-99",
            workers: [WORKER_AUTH],
            active_worker_id: WORKER_AUTH.worker_id,
            events: AUTH_EVENTS,
            next_seq: 10,
          });
        }
        return makePollPayload({
          conversation_id: null,
          available_conversations: SOLE_CONVERSATION,
        });
      },
    });

    await expect(harness.frame.locator("#stream .empty")).toContainText(
      "Waiting for sub-agents in this conversation",
    );
    await expect(harness.frame.locator("#stream .empty-browse-btn")).toHaveText(
      "Select another conversation (1)",
    );
    await expect(harness.frame.locator("#switcher .pill")).toHaveCount(0);
    await expect(harness.frame.locator("#switchConvBtn")).toBeHidden();
    await expect(harness.frame.locator("#composerWrap")).toBeHidden();
    await expect(harness.frame.locator("#promptInput")).toBeHidden();
    await expect(harness.frame.locator("#promptInput")).toBeDisabled();
    await expect(harness.frame.locator("#steerBtn")).toBeDisabled();
    await expect(harness.frame.locator("#interruptBtn")).toBeDisabled();

    await harness.sendNotification("ui/notifications/tool-input", {
      arguments: { conversation_id: "conv-sole-99" },
    });

    await expect(harness.frame.locator("#switcher .pill")).toContainText("auth-auditor");
    await expect(harness.frame.locator("#switchConvBtn")).toBeHidden();
    await expect(harness.frame.locator("#composerWrap")).toBeVisible();
    await expect(harness.frame.locator("#promptInput")).toBeVisible();
    await expect(harness.frame.locator("#promptInput")).toBeEnabled();
    harness.assertHealthy();
  });

  test("refuses concurrent focus_seq hijack and auto-binds only when single conversation is active", async ({
    page,
  }) => {
    let focusSeq = 1;
    let focusConversationId: string | null = "conv-auth-01";
    let availableConversations = MULTI_CONVERSATIONS;
    const harness = await mountSidebar(page, {
      initialPoll: (args) => {
        if (args.conversation_id === "conv-db-migration-02") {
          return makePollPayload({
            conversation_id: "conv-db-migration-02",
            workers: [WORKER_DB],
            active_worker_id: WORKER_DB.worker_id,
            events: PERMISSION_EVENTS,
            pending_permissions: PENDING_PERMISSIONS,
            next_seq: 7,
          });
        }
        return makePollPayload({
          conversation_id: null,
          available_conversations: availableConversations,
          focus_seq: focusSeq,
          focus_conversation_id: focusConversationId,
        });
      },
    });

    // Baseline focus_seq=1 must NOT auto-attach to pre-existing conversation (#53)
    await expect(harness.frame.locator("#stream .empty")).toContainText(
      "Waiting for sub-agents in this conversation",
    );
    await harness.frame.locator("#stream .empty-browse-btn").click();
    await expect(harness.frame.locator("#stream .empty-picker-title")).toHaveText(
      "Select a conversation",
    );

    // Concurrent conversations exist -> global focus_seq bump must NOT hijack the pane (#112)
    focusSeq = 2;
    focusConversationId = "conv-db-migration-02";
    await page.clock.runFor(2000);
    await expect(harness.frame.locator("#stream .empty-picker-title")).toHaveText(
      "Select a conversation",
    );
    await expect(harness.frame.locator("#switcher .pill")).toHaveCount(0);
    await expect(harness.frame.locator("#warningsBar")).toBeHidden();

    // Only the focused conversation remains -> new focus_seq binds cleanly with auto-attach notice
    availableConversations = MULTI_CONVERSATIONS.slice(1);
    focusSeq = 3;
    focusConversationId = "conv-db-migration-02";
    await page.clock.runFor(2000);

    await expect(harness.frame.locator("#stream .empty-picker")).toHaveCount(0);
    await expect(harness.frame.locator("#switcher .pill")).toContainText("db-migrator");
    await expect(harness.frame.locator("#switchConvBtn")).toBeVisible();
    await expect(harness.frame.locator("#warningsBar")).toBeVisible();
    await expect(harness.frame.locator("#warningsBar")).toContainText(
      "Auto-attached to conv-db-… (no host scope)",
    );
    await expect(harness.frame.locator("#composerWrap")).toBeVisible();

    // Host confirmation clears the auto-attach notice and hides Switch
    await harness.sendNotification("ui/notifications/host-context-changed", {
      hostContext: { conversationId: "conv-db-migration-02" },
    });
    await expect(harness.frame.locator("#switchConvBtn")).toBeHidden();
    await expect(harness.frame.locator("#warningsBar")).toBeHidden();
    harness.assertHealthy();
  });

  test("hides composer on waiting screen with no available conversations and handles host detach", async ({
    page,
  }) => {
    const harness = await mountSidebar(page, {
      hostCapabilities: { serverTools: {}, message: {} },
      initialPoll: makePollPayload({
        conversation_id: null,
        available_conversations: [],
      }),
    });

    const composerWrap = harness.frame.locator("#composerWrap");
    const promptInput = harness.frame.locator("#promptInput");
    const mentionPopover = harness.frame.locator("#mentionPopover");
    await expect(harness.frame.locator("#stream .empty")).toContainText(
      "Waiting for sub-agents in this conversation",
    );
    await expect(harness.frame.locator("#stream .empty-browse-btn")).toHaveCount(0);
    await expect(composerWrap).toBeHidden();
    await expect(promptInput).toBeHidden();
    await expect(promptInput).toBeDisabled();
    await expect(harness.frame.locator("#steerBtn")).toBeDisabled();
    await expect(harness.frame.locator("#interruptBtn")).toBeDisabled();

    // Ensure prompt input is not tabbable/focusable on the waiting screen
    await page.keyboard.press("Tab");
    await expect(promptInput).not.toBeFocused();

    // Attaching a conversation restores the composer; host-detaching back to waiting hides it and closes mention popover
    await harness.sendNotification("ui/notifications/tool-result", {
      structuredContent: makePollPayload({
        conversation_id: "conv-attached-1",
        workers: [WORKER_AUTH],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });
    await expect(composerWrap).toBeVisible();
    await expect(promptInput).toBeEnabled();
    await promptInput.fill("@");
    await expect(mentionPopover).toHaveClass(/open/);

    await harness.sendNotification("ui/notifications/tool-result", {
      structuredContent: makePollPayload({
        conversation_id: null,
        available_conversations: [],
      }),
    });
    await expect(harness.frame.locator("#stream .empty")).toContainText(
      "Waiting for sub-agents in this conversation",
    );
    await expect(composerWrap).toBeHidden();
    await expect(promptInput).toBeHidden();
    await expect(promptInput).toBeDisabled();
    await expect(promptInput).toHaveValue("");
    await expect(mentionPopover).not.toHaveClass(/open/);
    harness.assertHealthy();
  });

  for (const { initialize, message } of [
    { initialize: "pending", message: "Connecting…" },
    { initialize: "error", message: "Couldn't connect to Antigravity" },
  ] as const) {
    test(`hides the composer when initialization is ${initialize}`, async ({ page }) => {
      const harness = await mountSidebar(page, { initialize });
      await expect(harness.frame.locator("#stream .empty")).toContainText(message);
      await expect(harness.frame.locator("#composerWrap")).toBeHidden();
      await expect(harness.frame.locator("#promptInput")).toBeHidden();

      const aboutButton = harness.frame.locator("#aboutBtn");
      await page.keyboard.press("Tab");
      await expect(aboutButton).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(harness.frame.locator("#promptInput")).not.toBeFocused();
      harness.assertHealthy();
    });
  }

  test("keeps multi-conversation picker as explicit last-resort fallback and supports Back and Switch detach", async ({
    page,
  }) => {
    const harness = await mountSidebar(page, {
      initialPoll: (args) => {
        if (args.conversation_id === "conv-db-migration-02") {
          return makePollPayload({
            conversation_id: "conv-db-migration-02",
            workers: [WORKER_DB],
            active_worker_id: WORKER_DB.worker_id,
            events: PERMISSION_EVENTS,
            pending_permissions: PENDING_PERMISSIONS,
            next_seq: 7,
          });
        }
        return makePollPayload({
          conversation_id: null,
          available_conversations: MULTI_CONVERSATIONS,
        });
      },
    });

    await expect(harness.frame.locator("#stream .empty")).toContainText(
      "Waiting for sub-agents in this conversation",
    );
    await expect(harness.frame.locator("#stream .conv-item")).toHaveCount(0);
    const browseBtn = harness.frame.locator("#stream .empty-browse-btn");
    await expect(browseBtn).toHaveText("Select another conversation (2)");
    const browseColorMatchesTertiary = await browseBtn.evaluate((el) => {
      const emptyEl = el.closest(".empty");
      if (!emptyEl) return false;
      return getComputedStyle(el).color === getComputedStyle(emptyEl).color;
    });
    expect(browseColorMatchesTertiary).toBe(true);
    const composerWrap = harness.frame.locator("#composerWrap");
    const promptInput = harness.frame.locator("#promptInput");
    const mentionPopover = harness.frame.locator("#mentionPopover");
    await expect(composerWrap).toBeHidden();
    await expect(promptInput).toBeHidden();
    await expect(promptInput).toBeDisabled();
    await expect(harness.frame.locator("#steerBtn")).toBeDisabled();
    await expect(harness.frame.locator("#interruptBtn")).toBeDisabled();
    await harness.assertNoHorizontalOverflow();

    await browseBtn.click();
    const items = harness.frame.locator("#stream .conv-item");
    await expect(items).toHaveCount(2);
    const backBtn = harness.frame.locator("#stream .empty-picker-back");
    await expect(backBtn).toHaveCSS("height", "22px");
    await expect(backBtn).toHaveCSS("padding-left", "6px");
    await expect(backBtn).toHaveCSS("padding-right", "6px");
    const backColorMatchesTertiary = await backBtn.evaluate((el) => {
      const desc = el.closest(".empty-picker")?.querySelector(".empty-picker-desc");
      if (!desc) return false;
      return getComputedStyle(el).color === getComputedStyle(desc).color;
    });
    expect(backColorMatchesTertiary).toBe(true);
    await expect(items.nth(1)).toContainText("db-migrator");
    await expect(items.nth(1)).toContainText("1 permission");
    await expect(composerWrap).toBeHidden();
    await expect(promptInput).toBeHidden();
    await expect(promptInput).toBeDisabled();
    await harness.assertNoHorizontalOverflow();

    await backBtn.click();
    await expect(harness.frame.locator("#stream .empty")).toContainText(
      "Waiting for sub-agents in this conversation",
    );
    await expect(composerWrap).toBeHidden();
    await expect(promptInput).toBeHidden();
    await expect(promptInput).toBeDisabled();

    await harness.frame.locator("#stream .empty-browse-btn").click();
    await items.nth(1).click();
    await expect(harness.frame.locator("#switcher .pill")).toContainText("db-migrator");
    await expect(harness.frame.locator("#switchConvBtn")).toBeVisible();
    await expect(composerWrap).toBeVisible();
    await expect(promptInput).toBeVisible();
    await expect(promptInput).toBeEnabled();

    await promptInput.fill("@");
    await expect(mentionPopover).toHaveClass(/open/);

    await harness.frame.locator("#switchConvBtn").click();
    await expect(harness.frame.locator("#stream .conv-item")).toHaveCount(2);
    await expect(harness.frame.locator("#switchConvBtn")).toBeHidden();
    await expect(composerWrap).toBeHidden();
    await expect(promptInput).toBeHidden();
    await expect(promptInput).toBeDisabled();
    await expect(promptInput).toHaveValue("");
    await expect(mentionPopover).not.toHaveClass(/open/);
    harness.assertHealthy();
  });

  test("switches workers, renders stream artifacts, warnings, and closes active worker", async ({
    page,
  }) => {
    const closedIds = new Set<string>();
    const currentWorkers = () =>
      [WORKER_AUTH, WORKER_UI, WORKER_ERR].map((w) =>
        closedIds.has(w.worker_id) ? { ...w, status: "closed" as const } : w,
      );
    const harness = await mountSidebar(page, {
      initialPoll: (args) => {
        const workers = currentWorkers();
        if (args.worker_id === WORKER_ERR.worker_id && !closedIds.has(WORKER_ERR.worker_id)) {
          return makePollPayload({
            workers,
            active_worker_id: WORKER_ERR.worker_id,
            events: ERROR_EVENTS,
            next_seq: 4,
          });
        }
        return makePollPayload({
          workers,
          active_worker_id: WORKER_AUTH.worker_id,
          events: AUTH_EVENTS,
          next_seq: 10,
        });
      },
      onToolCall: (name, args) => {
        if (name === "close_worker" && typeof args.worker_id === "string") {
          closedIds.add(args.worker_id);
          return { structuredContent: { worker_id: args.worker_id, status: "closed" } };
        }
        return undefined;
      },
    });

    const stream = harness.frame.locator("#stream");
    const userCard = stream.locator(".msg-card.user");
    await expect(userCard).toContainText("session refresh middleware");
    await expect(userCard).toHaveCSS("border-radius", "18px");
    await expect
      .poll(async () => {
        const cardBox = await userCard.boundingBox();
        const streamBox = await stream.boundingBox();
        if (!cardBox || !streamBox) return null;
        return {
          rightAligned: Math.abs(cardBox.x + cardBox.width - (streamBox.x + streamBox.width)) <= 24,
          narrowerThanStream: cardBox.width <= streamBox.width * 0.86,
        };
      })
      .toEqual({ rightAligned: true, narrowerThanStream: true });
    await expect(stream.locator(".msg-assistant h3")).toHaveText("Findings");
    await expect(stream.locator(".msg-assistant pre code")).toContainText("singleFlight");
    await expect(stream.locator(".steer-divider.applied .steer-tag")).toHaveText("applied");
    await expect(stream.locator(".steer-divider:not(.applied) .steer-tag")).toHaveText("pending");
    await expect(stream.locator(".msg-card.peer")).toContainText("ui-polisher → auth-auditor");

    // Expand work group to verify thought, tool call (deduped), and inline diff rendering
    await stream.locator(".work-group > summary").click();
    await expect(stream.locator("details.thought summary")).toContainText("Thought");
    await expect(stream.locator("details.tool")).toHaveCount(2);
    await expect(stream.locator("details.tool .tool-title").first()).toHaveText(
      "grep_search src/auth",
    );
    await expect(stream.locator("details.tool .tool-status").first()).toHaveText("completed");
    await expect(stream.locator(".diff-del")).toContainText("refreshToken(session.id)");
    await expect(stream.locator(".diff-add")).toContainText("singleFlight");

    // Switch to error worker
    await harness.frame.locator("#switcher .pill .pill-select").nth(2).click();
    await expect(harness.frame.locator("#warningsBar")).toBeVisible();
    await expect(harness.frame.locator("#warningsBar")).toContainText("downgraded to 'high'");
    await expect(stream.locator(".msg-card.error")).toContainText("biome lint reported 2 unused");

    // Close active worker via its tab close button
    await harness.frame.locator("#switcher .pill .pill-close").nth(2).click();
    await expect(harness.frame.locator("#toast")).toContainText("Worker closed");
    const closeCalls = await harness.getToolCalls("close_worker");
    expect(closeCalls).toHaveLength(1);
    expect(closeCalls[0]?.args.worker_id).toBe(WORKER_ERR.worker_id);
    await expect(harness.frame.locator("#switcher .pill")).toHaveCount(2);
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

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
    await expect(harness.frame.locator("#toast")).toContainText("Permission allow_once");
    await expect
      .poll(async () => (await harness.getToolCalls("resolve_permission")).length)
      .toBe(1);

    // Select row 2 (No) -> Submit sends reject_once
    await choices.nth(1).click();
    await expect(choices.nth(1)).toHaveAttribute("aria-checked", "true");
    await harness.frame.locator(".perm-card .perm-submit-btn").click();
    await expect(harness.frame.locator("#toast")).toContainText("Permission reject_once");
    await expect
      .poll(async () => (await harness.getToolCalls("resolve_permission")).length)
      .toBe(2);

    // Skip sends cancel
    await harness.frame.locator(".perm-card .perm-skip-btn").click();
    await expect(harness.frame.locator("#toast")).toContainText("Permission cancel");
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

  test("applies host theme updates, clears stale variables, and handles null styles", async ({
    page,
  }) => {
    const harness = await mountSidebar(page, {
      hostContext: {
        ...THEME_PRESETS.tokyoNight,
        styles: {
          variables: { "--color-background-primary": "#16161e" },
          css: { fonts: "@font-face { font-family: 'TestFont'; src: local('Arial'); }" },
        },
      },
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
      }),
    });

    const docEl = harness.frame.locator("html");
    await expect(docEl).toHaveAttribute("data-theme", "dark");
    await expect(docEl).toHaveCSS("--color-background-primary", "#16161e");
    await expect(harness.frame.locator("#host-fonts")).toHaveCount(1);
    await expect(harness.frame.locator("#telra-web-fonts")).toHaveCount(0);

    await harness.sendNotification("ui/notifications/host-context-changed", {
      ...THEME_PRESETS.solarizedLight,
      styles: { variables: {} },
    });
    await expect(docEl).toHaveAttribute("data-theme", "light");
    await expect(docEl).toHaveCSS("--color-background-primary", "#fdf6e3");

    await harness.sendNotification("ui/notifications/host-context-changed", {
      styles: null,
    });
    await expect(harness.frame.locator("#host-fonts")).toHaveCount(0);
    await expect(harness.frame.locator("#telra-web-fonts")).toHaveCount(1);
    await expect(harness.frame.locator("#telra-web-fonts")).toHaveAttribute(
      "href",
      /Google\+Sans.*Google\+Sans\+Code/,
    );

    await harness.sendNotification("ui/notifications/host-context-changed", {
      ...THEME_PRESETS.strongDark,
      styles: { css: null },
    });
    await expect(docEl).toHaveAttribute("data-theme", "dark");
    await expect(docEl).toHaveAttribute("data-contrast", "strong");
    harness.assertHealthy();
  });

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

  test("forwards subagent @main inbox messages to ui/message once and acknowledges them", async ({
    page,
  }) => {
    const inbox = [
      {
        id: "msg-e2e-1",
        conversation_id: "conv-e2e-wake",
        sender: WORKER_AUTH.worker_id,
        sender_name: WORKER_AUTH.name,
        body: "All checks passed",
        ts: "2026-12-28T12:00:00.000Z",
      },
    ];
    const harness = await mountSidebar(page, {
      hostContext: { theme: "dark", conversationId: "conv-e2e-wake" },
      initialPoll: () =>
        makePollPayload({
          conversation_id: "conv-e2e-wake",
          workers: [WORKER_AUTH],
          active_worker_id: WORKER_AUTH.worker_id,
          events: AUTH_EVENTS,
          next_seq: 10,
          main_messages: [...inbox],
        }),
      onToolCall: (name, args) => {
        if (name === "ack_main_messages") {
          const ids = Array.isArray(args.message_ids) ? args.message_ids : [];
          for (let i = inbox.length - 1; i >= 0; i--) {
            if (ids.includes(inbox[i]?.id)) inbox.splice(i, 1);
          }
          return { structuredContent: { acked_ids: ids, remaining: inbox.length } };
        }
        return undefined;
      },
    });

    await expect.poll(async () => (await harness.getToolCalls("ack_main_messages")).length).toBe(1);

    const log = await harness.getLog();
    const uiMessages = log.filter((m) => m.method === "ui/message");
    expect(uiMessages).toHaveLength(1);
    expect(uiMessages[0]?.params).toEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: `[Message from ${WORKER_AUTH.name} (${WORKER_AUTH.worker_id})]\nAll checks passed`,
        },
      ],
    });
    const ackCalls = await harness.getToolCalls("ack_main_messages");
    expect(ackCalls[0]?.args).toEqual({
      conversation_id: "conv-e2e-wake",
      message_ids: ["msg-e2e-1"],
    });
    harness.assertHealthy();
  });

  test("updates interleaved tool action rows in place without duplicating", async ({ page }) => {
    const baseEvents: MockEvent[] = [
      {
        seq: 1,
        ts: "2026-12-27T11:59:55.000Z",
        type: "tool_call",
        tool_call_id: "tc-review-1",
        title: "rolane as reviewer submit-review --dry-run --head 702d45d --event REQUEST_CHANGES",
        status: "in_progress",
        raw_input: { dryRun: true },
      },
      {
        seq: 2,
        ts: "2026-12-27T11:59:56.000Z",
        type: "tool_call",
        tool_call_id: "tc-status-2",
        title: "rolane status",
        status: "completed",
      },
    ];
    let currentEvents: MockEvent[] = [...baseEvents];
    let nextSeq = 2;

    const harness = await mountSidebar(page, {
      initialPoll: () =>
        makePollPayload({
          workers: [{ ...WORKER_AUTH, status: "running", last_seq: nextSeq }],
          active_worker_id: WORKER_AUTH.worker_id,
          events: currentEvents,
          next_seq: nextSeq,
        }),
    });

    const stream = harness.frame.locator("#stream");
    await stream.locator(".work-group > summary").click();
    const tools = stream.locator("details.tool");
    await expect(tools).toHaveCount(2);
    await expect(tools.nth(0).locator(".tool-status")).toHaveText("in_progress");
    await expect(tools.nth(1).locator(".tool-title")).toHaveText("rolane status");

    // Expand the first row before its completion update arrives
    await tools.nth(0).locator("summary").click();
    await expect(tools.nth(0)).toHaveAttribute("open", "");

    currentEvents = [
      ...baseEvents,
      {
        seq: 3,
        ts: "2026-12-27T11:59:57.000Z",
        type: "tool_call_update",
        tool_call_id: "tc-review-1",
        title: "rolane as reviewer submit-review --dry-run --head 702d45d --event REQUEST_CHANGES",
        status: "completed",
        raw_output: { submitted: false, dryRun: true },
      },
    ];
    nextSeq = 3;

    await harness.sendNotification("ui/notifications/tool-result", {
      structuredContent: makePollPayload({
        workers: [{ ...WORKER_AUTH, status: "idle", last_seq: nextSeq }],
        active_worker_id: WORKER_AUTH.worker_id,
        events: currentEvents,
        next_seq: nextSeq,
      }),
    });

    await expect(tools).toHaveCount(2);
    await expect(tools.nth(0).locator(".tool-title")).toContainText(
      "rolane as reviewer submit-review --dry-run",
    );
    await expect(tools.nth(0).locator(".tool-status")).toHaveText("completed");
    await expect(tools.nth(0).locator(".tool-timer")).toHaveText("2s");
    await expect(tools.nth(0)).toHaveAttribute("open", "");
    await expect(tools.nth(0).locator(".tool-body")).toContainText("submitted");
    await expect(tools.nth(1).locator(".tool-title")).toHaveText("rolane status");
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  test("surfaces stale polling warning, freezes live timer, and recovers on valid poll", async ({
    page,
  }) => {
    const events: MockEvent[] = [
      {
        seq: 1,
        ts: "2026-12-27T11:59:55.000Z",
        type: "tool_call",
        tool_call_id: "tc-poll-1",
        title: "run_checks",
        status: "in_progress",
      },
    ];
    let pollPhase: "active" | "failing" | "recovered" = "active";
    let failCount = 0;
    let resolveTwoFailures!: () => void;
    const twoFailuresDone = new Promise<void>((r) => {
      resolveTwoFailures = r;
    });
    let releaseThirdFailure!: () => void;
    const thirdFailureGate = new Promise<void>((r) => {
      releaseThirdFailure = r;
    });

    const harness = await mountSidebar(page, {
      initialPoll: () =>
        makePollPayload({
          workers: [{ ...WORKER_AUTH, status: "running", last_seq: 1 }],
          active_worker_id: WORKER_AUTH.worker_id,
          events,
          next_seq: 1,
        }),
      onToolCall: async (name) => {
        if (name !== "poll_events") return undefined;
        if (pollPhase !== "failing") return undefined;
        failCount += 1;
        if (failCount <= 2) {
          if (failCount === 2) resolveTwoFailures();
          return {
            isError: true,
            content: [{ type: "text", text: "Unknown tool: poll_events" }],
          };
        }
        await thirdFailureGate;
        throw new Error("RPC connection lost");
      },
    });

    const warningsBar = harness.frame.locator("#warningsBar");
    const activeDot = harness.frame.locator("#switcher .pill .dot").first();
    const timer = harness.frame.locator(".work-group > summary .live-timer").first();

    // Initially healthy and actively pulsing
    await expect(warningsBar).toBeHidden();
    await expect(timer).toContainText("Working for");
    await expect(timer).toHaveAttribute("data-live-start");
    await expect(activeDot).toHaveClass(/running/);
    await expect(activeDot).not.toHaveClass(/stale/);
    const initialAnim = await activeDot.evaluate((el) => getComputedStyle(el).animationName);
    expect(initialAnim).not.toBe("none");

    // First 2 failures stay below threshold; 3rd failure is gated until assertions finish
    pollPhase = "failing";
    await twoFailuresDone;
    await expect(warningsBar).toBeHidden();
    await expect(activeDot).not.toHaveClass(/stale/);

    // Release 3rd failure to trip threshold and pause active indicator + live timer
    releaseThirdFailure();
    await expect(warningsBar).toBeVisible();
    await expect(warningsBar).toContainText("Polling disconnected");
    await expect(warningsBar).toContainText("RPC connection lost");
    await expect(warningsBar).toContainText("Retrying automatically");
    await expect(activeDot).toHaveClass(/stale/);
    const staleAnim = await activeDot.evaluate((el) => getComputedStyle(el).animationName);
    expect(staleAnim).toBe("none");
    await expect(timer).toHaveClass(/stale/);
    await expect(timer).toContainText("(stale)");
    await expect(timer).not.toHaveAttribute("data-live-start");

    // Advancing wall-clock time and ticking intervals must not mutate the frozen timer
    const frozenText = await timer.textContent();
    await page.clock.setFixedTime(new Date(FIXED_NOW_MS + 5000));
    await page.clock.runFor(1500);
    await expect(timer).toHaveText(frozenText ?? "");

    // Recovery clears warning and applies latest idle status
    pollPhase = "recovered";
    harness.setPollHandler(
      makePollPayload({
        workers: [{ ...WORKER_AUTH, status: "idle", last_seq: 2 }],
        active_worker_id: WORKER_AUTH.worker_id,
        events: [
          ...events,
          {
            seq: 2,
            ts: "2026-12-27T11:59:59.000Z",
            type: "tool_call_update",
            tool_call_id: "tc-poll-1",
            title: "run_checks",
            status: "completed",
          },
        ],
        next_seq: 2,
      }),
    );
    await expect(warningsBar).toBeHidden();
    await expect(activeDot).toHaveClass(/idle/);
    await expect(activeDot).not.toHaveClass(/stale/);
    await expect(timer).toContainText("Worked for");
    await expect(timer).not.toHaveClass(/stale/);
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  test("reconnects on its own after backing off, and at once when the pane regains focus", async ({
    page,
  }) => {
    let failing = false;
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [{ ...WORKER_AUTH, status: "running", last_seq: 1 }],
        active_worker_id: WORKER_AUTH.worker_id,
      }),
      onToolCall: (name) => {
        if (name !== "poll_events" || !failing) return undefined;
        return { isError: true, content: [{ type: "text", text: "daemon restarting" }] };
      },
    });
    const warningsBar = harness.frame.locator("#warningsBar");

    failing = true;
    await expect(warningsBar).toContainText("Retrying automatically (attempt 1)");
    await expect(warningsBar).not.toContainText("Close and reopen");

    // Recovery needs no user action.
    failing = false;
    await expect(warningsBar).toBeHidden();

    // Fast-forward a dead binding through its backoff until the cap.
    failing = true;
    await expect(warningsBar).toContainText("(attempt 1)");
    for (const [index, delayMs] of [1000, 2000, 4000, 8000, 16000].entries()) {
      await page.clock.runFor(delayMs);
      await expect(warningsBar).toContainText(`(attempt ${index + 2})`);
    }
    await expect(warningsBar).toContainText(
      "Close and reopen the Telra side pane if this persists",
    );

    // The next timed retry is 30s away, so only the focus event can recover within the timeout.
    failing = false;
    await harness.frame.locator("html").evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(warningsBar).toBeHidden();
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  test("answers host requests and stops polling on teardown", async ({ page }) => {
    const harness = await mountSidebar(page);
    await page.evaluate(() => {
      const replies: unknown[] = [];
      Object.assign(window, { __replies: replies });
      window.addEventListener("message", (event) => {
        if (event.data?.method === undefined) replies.push(event.data);
      });
      window.__sendToSidebar({ jsonrpc: "2.0", method: "ui/notifications/unknown" });
      window.__sendToSidebar({ jsonrpc: "2.0", id: "u", method: "ui/unknown" });
      window.__sendToSidebar({ jsonrpc: "2.0", id: "t", method: "ui/resource-teardown" });
    });

    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __replies: unknown[] }).__replies))
      .toEqual([
        {
          jsonrpc: "2.0",
          id: "u",
          error: { code: -32601, message: "Method not found: ui/unknown" },
        },
        { jsonrpc: "2.0", id: "t", result: {} },
      ]);
    harness.assertHealthy();
  });
});
