import { expect, test } from "@playwright/test";
import {
  AUTH_EVENTS,
  MULTI_CONVERSATIONS,
  makePollPayload,
  PENDING_PERMISSIONS,
  PERMISSION_EVENTS,
  SOLE_CONVERSATION,
  WORKER_AUTH,
  WORKER_DB,
} from "./fixtures.ts";
import { mountSidebar } from "./host.ts";

test.describe("Telra sidebar conversations", () => {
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

  test("dismisses the auto-attach notice and keeps Switch available", async ({ page }) => {
    let focusSeq = 1;
    const harness = await mountSidebar(page, {
      initialPoll: (args) =>
        args.conversation_id === "conv-db-migration-02"
          ? makePollPayload({
              conversation_id: "conv-db-migration-02",
              workers: [WORKER_DB],
              active_worker_id: WORKER_DB.worker_id,
            })
          : makePollPayload({
              conversation_id: null,
              available_conversations: MULTI_CONVERSATIONS.slice(1, 2),
              focus_seq: focusSeq,
              focus_conversation_id: "conv-db-migration-02",
            }),
    });
    await expect(harness.frame.locator("#stream .empty")).toBeVisible();
    focusSeq = 2;
    await page.clock.runFor(2000);

    const dismiss = harness.frame.getByRole("button", { name: "Dismiss auto-attach notice" });
    await expect(dismiss).toBeVisible();
    await dismiss.press("Enter");

    await expect(harness.frame.locator("#warningsBar")).toBeHidden();
    await expect(harness.frame.locator("#switchConvBtn")).toBeFocused();
    await page.clock.runFor(2000);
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
});
