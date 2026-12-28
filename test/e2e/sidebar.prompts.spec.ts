import { expect, type Locator, test } from "@playwright/test";
import {
  type MockEvent,
  makePollPayload,
  THEME_PRESETS,
  WORKER_AUTH,
  WORKER_UI,
} from "./fixtures.ts";
import { mountSidebar, type SidebarHarness } from "./host.ts";

const COLLAPSED_LINES = 6;
const SECOND_LINE_OFFSET_PX = 32;
const UNBROKEN_LENGTH = 200;

const LONG_PROMPT = Array.from(
  { length: 12 },
  (_, i) => `Step ${i + 1}: audit the session refresh middleware for parallel rotation races.`,
).join(" ");

const PROMPT_EVENTS: MockEvent[] = [
  { seq: 1, ts: "2026-12-27T11:59:00.000Z", type: "user_prompt", text: LONG_PROMPT },
  { seq: 2, ts: "2026-12-27T11:59:10.000Z", type: "assistant_chunk", text: "Audit complete." },
  { seq: 3, ts: "2026-12-27T11:59:20.000Z", type: "user_prompt", text: "Ship it." },
  { seq: 4, ts: "2026-12-27T11:59:30.000Z", type: "user_prompt", text: LONG_PROMPT },
];

function promptPayload(events: MockEvent[]) {
  return makePollPayload({
    workers: [WORKER_AUTH, WORKER_UI],
    active_worker_id: WORKER_AUTH.worker_id,
    events,
    next_seq: events.length,
  });
}

function mountPrompts(page: Parameters<typeof mountSidebar>[0]): Promise<SidebarHarness> {
  return mountSidebar(page, {
    hostContext: THEME_PRESETS.defaultDark,
    initialPoll: promptPayload(PROMPT_EVENTS),
  });
}

function visibleLines(card: Locator): Promise<number> {
  return card.locator(".prompt-text").evaluate((el) => {
    return Math.round(el.clientHeight / Number.parseFloat(getComputedStyle(el).lineHeight));
  });
}

test.describe("Telra sidebar large prompts", () => {
  test("collapses large initial and follow-up prompts, leaving short ones alone", async ({
    page,
  }) => {
    const harness = await mountPrompts(page);
    const cards = harness.frame.locator(".msg-card.user");
    const toggles = harness.frame.getByRole("button", { name: "Show full prompt" });

    await expect(toggles).toHaveCount(2);
    for (const index of [0, 2]) {
      await expect(cards.nth(index)).toHaveClass(/collapsible/);
      await expect(cards.nth(index).locator(".prompt-text")).not.toHaveCSS("mask-image", "none");
      expect(await visibleLines(cards.nth(index))).toBe(COLLAPSED_LINES);
    }

    const short = cards.nth(1);
    await expect(short).not.toHaveClass(/collapsible/);
    await expect(short.locator(".prompt-text")).toHaveCSS("mask-image", "none");
    await expect(short.getByRole("button")).toHaveCount(0);
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  test("click expands and collapses, but not at the end of a text selection", async ({ page }) => {
    const harness = await mountPrompts(page);
    const card = harness.frame.locator(".msg-card.user").first();
    const text = card.locator(".prompt-text");

    await card.click();
    await expect(card.getByRole("button")).toHaveAttribute("aria-expanded", "true");
    await expect(text).toHaveCSS("mask-image", "none");
    expect(await visibleLines(card)).toBeGreaterThan(COLLAPSED_LINES);

    // Drag along the second line: headless Chromium can fail to start a selection on the first,
    // with or without the collapse styles.
    await harness.frame.locator("#stream").evaluate((el) => el.scrollTo(0, 0));
    const box = await text.boundingBox();
    if (!box) throw new Error("prompt text is not rendered");
    const dragY = box.y + SECOND_LINE_OFFSET_PX;
    await page.mouse.move(box.x + 5, dragY);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, dragY, { steps: 5 });
    await page.mouse.up();
    expect(await text.evaluate((el) => String(el.ownerDocument.getSelection()))).not.toBe("");
    await expect(card.getByRole("button")).toHaveAttribute("aria-expanded", "true");

    await text.evaluate((el) => el.ownerDocument.getSelection()?.removeAllRanges());
    await card.click();
    await expect(card.getByRole("button")).toHaveAttribute("aria-expanded", "false");
    expect(await visibleLines(card)).toBe(COLLAPSED_LINES);
    harness.assertHealthy();
  });

  test("keyboard toggles and stays expanded and focused across stream re-renders", async ({
    page,
  }) => {
    const harness = await mountPrompts(page);
    const card = harness.frame.locator(".msg-card.user").first();
    const toggle = card.getByRole("button");

    await toggle.focus();
    await toggle.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");

    harness.setPollHandler(
      promptPayload([
        ...PROMPT_EVENTS,
        { seq: 5, ts: "2026-12-27T11:59:40.000Z", type: "assistant_chunk", text: "New output." },
      ]),
    );
    await expect(harness.frame.locator("#stream")).toContainText("New output.");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(toggle).toBeFocused();

    await toggle.press("Space");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    harness.assertHealthy();
  });

  test("an expanded prompt taller than the pane keeps the scroll position", async ({ page }) => {
    const tallEvents: MockEvent[] = [
      { ...PROMPT_EVENTS[0], text: LONG_PROMPT.repeat(5) } as MockEvent,
    ];
    const harness = await mountSidebar(page, { initialPoll: promptPayload(tallEvents) });
    const stream = harness.frame.locator("#stream");
    const scrollTop = () => stream.evaluate((el) => Math.round(el.scrollTop));
    const distanceFromBottom = () =>
      stream.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop));
    const appendChunk = async (seq: number) => {
      tallEvents.push({
        seq,
        ts: "2026-12-27T11:59:40.000Z",
        type: "assistant_chunk",
        text: `Chunk ${seq}. `,
      });
      harness.setPollHandler(promptPayload(tallEvents));
      await expect(stream).toContainText(`Chunk ${seq}.`);
      // Let the resize observer's first callback run before reading the position.
      await stream.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(null))));
    };

    await harness.frame.locator(".msg-card.user").click();
    await stream.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await appendChunk(2);
    expect(await distanceFromBottom()).toBe(0);

    await stream.evaluate((el) => el.scrollTo(0, el.scrollHeight / 2));
    const midway = await scrollTop();
    await appendChunk(3);
    expect(await scrollTop()).toBe(midway);
    harness.assertHealthy();
  });

  test("keeps line breaks and blank lines, wrapping long unbroken lines", async ({ page }) => {
    const unbroken = "x".repeat(UNBROKEN_LENGTH);
    const harness = await mountSidebar(page, {
      initialPoll: promptPayload([
        { ...PROMPT_EVENTS[0], text: "Goal:\n\n- one\n- two" } as MockEvent,
        { ...PROMPT_EVENTS[2], text: unbroken } as MockEvent,
        { ...PROMPT_EVENTS[3], text: "line\n".repeat(COLLAPSED_LINES * 2) } as MockEvent,
      ]),
    });
    const cards = harness.frame.locator(".msg-card.user");

    expect(await visibleLines(cards.nth(0))).toBe(4);
    expect(await visibleLines(cards.nth(1))).toBeGreaterThan(1);
    await expect(cards.nth(2)).toHaveClass(/collapsible/);
    expect(await visibleLines(cards.nth(2))).toBe(COLLAPSED_LINES);
    await harness.assertNoHorizontalOverflow();
    harness.assertHealthy();
  });

  test("updates collapsibility when the pane is resized", async ({ page }) => {
    const harness = await mountPrompts(page);
    const card = harness.frame.locator(".msg-card.user").first();
    await expect(card).toHaveClass(/collapsible/);

    await page.setViewportSize({ width: 2400, height: 760 });
    await expect(card).not.toHaveClass(/collapsible/);
    await expect(card.getByRole("button")).toHaveCount(0);

    await page.setViewportSize({ width: 400, height: 760 });
    await expect(card).toHaveClass(/collapsible/);
    harness.assertHealthy();
  });
});

const MULTILINE_TEXT = "Goal:\n\n- one\n- two";
const MULTILINE_TEXT_LINES = 4;

const STREAM_TEXT_CASES = [
  { name: "applied steer text", selector: ".steer-text", type: "user_steer", status: "applied" },
  { name: "pending steer text", selector: ".steer-text", type: "user_steer", status: "pending" },
  { name: "peer messages", selector: ".peer-body", type: "peer_message", status: "delivered" },
  { name: "error cards", selector: ".msg-card.error", type: "error", status: undefined },
] as const;

function renderedLines(element: Locator): Promise<number> {
  return element.evaluate((el) => {
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    const lineHeight = Number.parseFloat(getComputedStyle(el).lineHeight);
    return Math.round(range.getBoundingClientRect().height / lineHeight);
  });
}

test.describe("Telra sidebar multi-line stream text", () => {
  for (const { name, selector, type, status } of STREAM_TEXT_CASES) {
    test(`${name} keep line breaks and wrap long unbroken lines`, async ({ page }) => {
      const event = { ts: "2026-12-27T11:59:00.000Z", type, status };
      const harness = await mountSidebar(page, {
        initialPoll: promptPayload([
          { ...event, seq: 1, text: MULTILINE_TEXT },
          { ...event, seq: 2, text: "x".repeat(UNBROKEN_LENGTH) },
        ]),
      });
      const texts = harness.frame.locator(selector);

      expect(await renderedLines(texts.nth(0))).toBe(MULTILINE_TEXT_LINES);
      expect(await renderedLines(texts.nth(1))).toBeGreaterThan(1);
      await harness.assertNoHorizontalOverflow();
      harness.assertHealthy();
    });
  }
});
