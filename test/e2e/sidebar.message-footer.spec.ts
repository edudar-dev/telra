import { expect, type Page, test } from "@playwright/test";
import { type MockEvent, makePollPayload, THEME_PRESETS, WORKER_AUTH } from "./fixtures.ts";
import { mountSidebar } from "./host.ts";

const LONG_PROMPT = "Audit the session refresh middleware for parallel rotation races. ".repeat(12);
const RESPONSE = "**Done.** See `src/auth.ts`.";

const EVENTS: MockEvent[] = [
  { seq: 1, ts: "2026-12-27T11:55:00.000Z", type: "user_prompt", text: LONG_PROMPT },
  { seq: 2, ts: "2026-12-27T11:51:00.000Z", type: "assistant_chunk", text: RESPONSE },
];

function footerPayload(events: MockEvent[]) {
  return makePollPayload({
    workers: [WORKER_AUTH],
    active_worker_id: WORKER_AUTH.worker_id,
    events,
    next_seq: events.length,
  });
}

/** Stands in for the system clipboard, which headless frames cannot read back. */
function recordClipboard(page: Page) {
  return page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          document.documentElement.dataset.copied = text;
        },
      },
    });
  });
}

test.describe("Telra sidebar message footers", () => {
  for (const [theme, hostContext] of [
    ["dark", THEME_PRESETS.defaultDark],
    ["light", THEME_PRESETS.defaultLight],
  ] as const) {
    test(`align, copy and keep the prompt collapsed — ${theme}`, async ({ page }) => {
      await recordClipboard(page);
      const harness = await mountSidebar(page, {
        hostContext,
        initialPoll: footerPayload(EVENTS),
      });
      const html = harness.frame.locator("html");
      const card = harness.frame.locator(".msg-card.user");
      const response = harness.frame.locator(".msg-assistant");
      const promptFooter = harness.frame.locator(".msg-footer.from-user");
      const responseFooter = harness.frame.locator(".msg-footer.from-assistant");
      await expect(html).toHaveAttribute("data-theme", theme);
      await expect(promptFooter.locator("time")).toHaveText("5m ago");
      await expect(responseFooter.locator("time")).toHaveText("9m ago");

      const box = async (locator: typeof card) => {
        const bounds = await locator.boundingBox();
        if (!bounds) throw new Error("not rendered");
        return bounds;
      };
      const [cardBox, promptBox] = [await box(card), await box(promptFooter)];
      expect(promptBox.y).toBeGreaterThanOrEqual(cardBox.y + cardBox.height);
      expect(promptBox.x + promptBox.width).toBeCloseTo(cardBox.x + cardBox.width, 0);
      const [responseBox, responseRow] = [await box(response), await box(responseFooter)];
      expect(responseRow.y).toBeGreaterThanOrEqual(responseBox.y + responseBox.height - 4);
      expect(responseRow.x).toBeCloseTo(responseBox.x, 0);

      const copyPrompt = promptFooter.getByRole("button", { name: "Copy prompt" });
      await copyPrompt.click();
      await expect(html).toHaveAttribute("data-copied", LONG_PROMPT);
      await expect(copyPrompt).toHaveAttribute("data-copied", "");
      await expect(harness.frame.locator("#announcer")).toHaveText("Copied");
      await expect(card.getByRole("button")).toHaveAttribute("aria-expanded", "false");
      await promptFooter.locator("time").click();
      await expect(card.getByRole("button")).toHaveAttribute("aria-expanded", "false");

      const copyResponse = responseFooter.getByRole("button", { name: "Copy response" });
      await copyResponse.focus();
      // Only keyboard focus draws the ring, so leave the button and come back by key.
      await copyResponse.press("Tab");
      await harness.frame.locator(":focus").press("Shift+Tab");
      await expect(copyResponse).toBeFocused();
      await expect(copyResponse).not.toHaveCSS("outline-style", "none");
      await copyResponse.press("Enter");
      await expect(html).toHaveAttribute("data-copied", RESPONSE);
      await harness.assertNoHorizontalOverflow();
      harness.assertHealthy();
    });
  }

  test("shows older footers on hover or focus and the latest response's always", async ({
    page,
  }) => {
    const harness = await mountSidebar(page, {
      initialPoll: footerPayload([
        ...EVENTS,
        { seq: 3, ts: "2026-12-27T11:58:00.000Z", type: "user_prompt", text: "Ship it." },
        { seq: 4, ts: "2026-12-27T11:59:00.000Z", type: "assistant_chunk", text: "Shipped." },
      ]),
    });
    const footers = harness.frame.locator(".msg-footer");
    const [prompt, older, latest] = [footers.nth(0), footers.nth(1), footers.nth(3)];
    await expect(footers).toHaveCount(4);
    await expect(latest).toHaveCSS("opacity", "1");
    await expect(prompt).toHaveCSS("opacity", "0");
    await expect(older).toHaveCSS("opacity", "0");

    await harness.frame.locator(".msg-assistant").first().hover();
    await expect(older).toHaveCSS("opacity", "1");
    await expect(prompt).toHaveCSS("opacity", "0");
    await harness.frame.locator(".msg-card.user").first().hover();
    await expect(prompt).toHaveCSS("opacity", "1");
    await expect(older).toHaveCSS("opacity", "0");

    // A hidden age stays out of text selected across messages.
    await expect(older.locator("time")).toHaveCSS("user-select", "none");

    // A click leaves focus behind, which must not hold the row open; keyboard focus does.
    const copy = older.getByRole("button");
    await copy.click();
    await latest.hover();
    await expect(older).toHaveCSS("opacity", "0");
    await copy.press("Tab");
    await harness.frame.locator(":focus").press("Shift+Tab");
    await expect(older).toHaveCSS("opacity", "1");
    harness.assertHealthy();
  });

  test("copies the whole of a response that grew after it was first shown", async ({ page }) => {
    await recordClipboard(page);
    const harness = await mountSidebar(page, { initialPoll: footerPayload(EVENTS) });
    const copy = harness.frame.getByRole("button", { name: "Copy response" });
    await expect(copy).toBeVisible();
    await copy.focus();

    harness.setPollHandler(
      footerPayload([
        ...EVENTS,
        { seq: 3, ts: "2026-12-27T11:59:00.000Z", type: "assistant_chunk", text: " More." },
      ]),
    );
    await expect(harness.frame.locator(".msg-footer.from-assistant time")).toHaveText("1m ago");
    await expect(copy).toBeFocused();
    await copy.click();
    await expect(harness.frame.locator("html")).toHaveAttribute("data-copied", `${RESPONSE} More.`);
    harness.assertHealthy();
  });

  test("reports a refused clipboard on the button without an error", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error("denied")) },
      });
      document.execCommand = () => false;
    });
    const harness = await mountSidebar(page, { initialPoll: footerPayload(EVENTS) });
    const copy = harness.frame.getByRole("button", { name: "Copy prompt" });

    await copy.click();
    await expect(copy).toHaveAttribute("data-failed", "");
    await expect(harness.frame.locator("#announcer")).toHaveText("Copy failed");
    harness.assertHealthy();
  });
});
