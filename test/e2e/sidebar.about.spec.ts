import { expect, test } from "@playwright/test";
import {
  AUTH_EVENTS,
  FIXED_NOW,
  makePollPayload,
  THEME_PRESETS,
  WORKER_AUTH,
  WORKER_UI,
} from "./fixtures.ts";
import { mountSidebar, SIDEBAR_VERSION } from "./host.ts";

const HEALTHY_DIAGNOSTICS = {
  mcp_version: SIDEBAR_VERSION,
  daemon_version: SIDEBAR_VERSION,
  daemon_ok: true,
  daemon_pid: 4242,
  daemon_started_at: "2026-12-27T11:45:00.000Z",
};

// The build date follows the viewer's locale and time zone, so both are pinned.
test.use({ locale: "en-US", timezoneId: "America/New_York" });

test.describe("Telra About dialog", () => {
  test("opens from active sidebar, copies sanitized diagnostics, updates live, and restores focus on Escape", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const store = { copied: "" };
      (window as unknown as { __copiedDiagnostics: { copied: string } }).__copiedDiagnostics =
        store;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            store.copied = text;
          },
          readText: async () => store.copied,
        },
      });
    });
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH, WORKER_UI],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
        diagnostics: HEALTHY_DIAGNOSTICS,
      }),
    });

    const trigger = harness.frame.locator("#aboutBtn");
    const dialog = harness.frame.locator("#aboutDialog");
    await expect(trigger).toBeVisible();
    await expect(dialog).toBeHidden();

    // Ensure trigger does not collide with topbar tabs or buttons
    const triggerBox = await trigger.boundingBox();
    const switcherBox = await harness.frame.locator("#switcher").boundingBox();
    expect(triggerBox).not.toBeNull();
    expect(switcherBox).not.toBeNull();
    if (triggerBox && switcherBox) {
      expect(switcherBox.x + switcherBox.width).toBeLessThanOrEqual(triggerBox.x + 1);
    }

    await trigger.click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "About Telra" })).toBeVisible();
    await expect(dialog.locator("#aboutVersionValue")).toHaveText(SIDEBAR_VERSION);
    await expect(dialog.locator("#aboutBuildIdValue")).toHaveText("f0b953c");
    await expect(dialog.locator("#aboutBuildDateValue")).toHaveText(/^Dec 27, 2026, 6:30\sAM EST$/);
    await expect(dialog.locator("#aboutConnectionBadge")).toHaveText("connected");
    await expect(dialog.locator("#aboutServerVersionBadge")).toHaveText("match");
    await expect(dialog.locator("#aboutDaemonBadge")).toHaveText("healthy · PID 4242");
    await expect(dialog.locator("#aboutDaemonStartedValue")).toHaveText("15m ago");
    await expect(dialog.locator("#aboutLastPollValue")).toHaveText("just now");
    await expect(dialog.locator("#aboutPollErrorsBadge")).toHaveText("0");
    await expect(dialog.locator("#aboutScopeValue")).toHaveText("host");
    await expect(dialog.locator("#aboutWorkersValue")).toHaveText("2 open (1 active)");
    await expect(dialog.locator("#aboutMismatchAlert")).toBeHidden();

    // Focus lands on Close button inside dialog
    const closeFooterBtn = dialog.locator(".about-footer button[type='submit']");
    await expect(closeFooterBtn).toBeFocused();

    // Copy diagnostics writes clean sanitized markdown and shows status feedback
    const copyBtn = dialog.locator("#aboutCopyBtn");
    await copyBtn.click();
    await expect(dialog.locator("#aboutCopyStatus")).toHaveText("Copied");
    const copied = await harness.frame
      .locator("#aboutDialog")
      .evaluate(
        () =>
          (window as unknown as { __copiedDiagnostics?: { copied: string } }).__copiedDiagnostics
            ?.copied ?? "",
      );
    expect(copied).toContain("### Telra Diagnostics");
    expect(copied).toMatch(/\(build f0b953c, Dec 27, 2026, 6:30\sAM EST\)/);
    expect(copied).toContain(`Version: ${SIDEBAR_VERSION} (build f0b953c, `);
    expect(copied).toContain("Connection: connected");
    expect(copied).toContain("Scope source: host");
    expect(copied).toContain("Workers: 2 open (1 active)");
    expect(copied).not.toContain("conv-auth-01");
    expect(copied).not.toContain("4242");

    // Fail subsequent polls so lastPollOkAt stays pinned while the live timer ticks forward
    harness.setToolHandler((name) => {
      if (name === "poll_events") {
        return { isError: true, structuredContent: { error: { message: "Paused" } } };
      }
      return undefined;
    });
    await copyBtn.focus();
    await page.clock.setFixedTime(new Date(Date.parse(FIXED_NOW) + 12_000));
    await page.clock.runFor(1_000);
    await expect(dialog.locator("#aboutLastPollValue")).toHaveText("12s ago");
    await expect(copyBtn).toBeFocused();

    // Escape closes dialog and restores focus to trigger
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();

    // Clicking backdrop light-dismisses dialog
    await trigger.click();
    await expect(dialog).toBeVisible();
    await page.mouse.click(5, 5);
    await expect(dialog).toBeHidden();

    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  test("stays accessible in empty waiting state without adding a blank topbar strip", async ({
    page,
  }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: makePollPayload({
        conversation_id: null,
        available_conversations: [],
        diagnostics: HEALTHY_DIAGNOSTICS,
      }),
    });

    await expect(harness.frame.locator("#topbar")).toBeHidden();
    await harness.frame.locator("#aboutBtn").click();
    const dialog = harness.frame.locator("#aboutDialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("#aboutScopeValue")).toHaveText("none");
    await expect(dialog.locator("#aboutWorkersValue")).toHaveText("0 open (0 active)");
    await dialog.locator(".about-footer button[type='submit']").click();
    await expect(dialog).toBeHidden();
    harness.assertHealthy();
  });

  test("visual — About dialog dark theme", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH, WORKER_UI],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
        diagnostics: HEALTHY_DIAGNOSTICS,
      }),
    });
    await harness.frame.locator("#aboutBtn").click();
    await expect(harness.frame.locator("#aboutDialog")).toBeVisible();
    await expect(page).toHaveScreenshot("about-dialog-dark.png");
    harness.assertHealthy();
  });

  test("visual — About dialog light theme", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultLight,
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH, WORKER_UI],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
        diagnostics: HEALTHY_DIAGNOSTICS,
      }),
    });
    await expect(harness.frame.locator("html")).toHaveAttribute("data-theme", "light");
    await harness.frame.locator("#aboutBtn").click();
    await expect(harness.frame.locator("#aboutDialog")).toBeVisible();
    await expect(page).toHaveScreenshot("about-dialog-light.png");
    harness.assertHealthy();
  });

  test("visual — About dialog version mismatch and poll errors", async ({ page }) => {
    let failPolls = false;
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH, WORKER_UI],
        active_worker_id: WORKER_AUTH.worker_id,
        events: AUTH_EVENTS,
        next_seq: 10,
        diagnostics: {
          ...HEALTHY_DIAGNOSTICS,
          mcp_version: "0.2.0",
        },
      }),
      onToolCall: (name) => {
        if (name === "poll_events" && failPolls) {
          return {
            isError: true,
            structuredContent: {
              error: { message: "HTTP 503 Bearer secret-tok at /Users/alice/tmp" },
            },
          };
        }
        return undefined;
      },
    });
    await page.clock.pauseAt(Date.parse(FIXED_NOW));
    failPolls = true;
    await harness.frame.locator("#aboutBtn").click();
    const dialog = harness.frame.locator("#aboutDialog");
    for (let i = 1; i <= 3; i++) {
      await page.clock.runFor(450);
      await expect(dialog.locator("#aboutPollErrorsBadge")).toHaveText(String(i));
    }
    await expect(dialog.locator("#aboutMismatchAlert")).toBeVisible();
    await expect(dialog.locator("#aboutConnectionBadge")).toHaveText("disconnected");
    await expect(dialog.locator("#aboutPollErrorsBadge")).toHaveText("3");
    await expect(dialog.locator("#aboutPollErrorDetail")).toContainText("Bearer [redacted]");
    await expect(dialog.locator("#aboutPollErrorDetail")).not.toContainText("secret-tok");
    await expect(page).toHaveScreenshot("about-dialog-mismatch-error.png");
    harness.assertHealthy();
  });
});

test.describe("Telra About dialog fallbacks", () => {
  test("copies through execCommand when the Clipboard API is blocked", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error("blocked")) },
      });
      document.addEventListener("copy", () => {
        const field = document.activeElement as HTMLTextAreaElement | null;
        document.documentElement.dataset.copied =
          field?.value?.slice(field.selectionStart, field.selectionEnd) ?? "";
      });
    });
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: makePollPayload({ diagnostics: HEALTHY_DIAGNOSTICS }),
    });
    await harness.frame.locator("#aboutBtn").click();
    await harness.frame.locator("#aboutCopyBtn").click();
    await expect(harness.frame.locator("#aboutCopyStatus")).toHaveText("Copied");
    await expect(harness.frame.locator("html")).toHaveAttribute(
      "data-copied",
      /### Telra Diagnostics/,
    );
    harness.assertHealthy();
  });

  test("hides the server version badge when no server version is known", async ({ page }) => {
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: makePollPayload({}),
    });
    await harness.frame.locator("#aboutBtn").click();
    await expect(harness.frame.locator("#aboutServerVersionValue")).toHaveText("unknown");
    await expect(harness.frame.locator("#aboutServerVersionBadge")).toBeHidden();
    harness.assertHealthy();
  });
});
