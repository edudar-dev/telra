import { expect, type Locator, test } from "@playwright/test";
import { AUTH_EVENTS, MULTI_CONVERSATIONS, makePollPayload, WORKER_AUTH } from "./fixtures.ts";
import { mountSidebar } from "./host.ts";

const EMPTY_HEIGHT_PX = 44;
const MAX_PANE_SHARE = 0.25;
const PANE = { width: 400, height: 760 };
const TALL_PANE = { width: 400, height: 1000 };
const SCROLLING_PANE = { width: 400, height: 420 };
const TINY_PANE = { width: 400, height: 150 };
const SHORT_PROMPT = Array.from({ length: 5 }, (_, i) => `line ${i + 1}`).join("\n");
const LONG_PROMPT = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n");
const WRAPPING_PROMPT = "wrap this sentence without any newline ".repeat(8);

const heightOf = (locator: Locator) => locator.evaluate((el) => el.getBoundingClientRect().height);
const overflows = (locator: Locator) => locator.evaluate((el) => el.scrollHeight > el.clientHeight);
const distanceFromBottom = (locator: Locator) =>
  locator.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);

const mountWithWorker = (page: Parameters<typeof mountSidebar>[0]) =>
  mountSidebar(page, {
    initialPoll: makePollPayload({
      workers: [WORKER_AUTH],
      active_worker_id: WORKER_AUTH.worker_id,
      events: AUTH_EVENTS,
      next_seq: 10,
    }),
  });

test.describe("Telra prompt input height", () => {
  test("grows and shrinks with its text, including wrapped lines", async ({ page }) => {
    const harness = await mountWithWorker(page);
    const input = harness.frame.locator("#promptInput");
    await expect.poll(() => heightOf(input)).toBe(EMPTY_HEIGHT_PX);

    await input.fill(SHORT_PROMPT);
    await expect.poll(() => heightOf(input)).toBeGreaterThan(EMPTY_HEIGHT_PX);
    expect(await overflows(input)).toBe(false);

    await input.fill(WRAPPING_PROMPT);
    await expect.poll(() => heightOf(input)).toBeGreaterThan(EMPTY_HEIGHT_PX);
    expect(await overflows(input)).toBe(false);

    await input.fill("one line");
    await expect.poll(() => heightOf(input)).toBe(EMPTY_HEIGHT_PX);
    harness.assertHealthy();
  });

  test("stops at a quarter of the pane height and follows pane resizes", async ({ page }) => {
    await page.setViewportSize(PANE);
    const harness = await mountWithWorker(page);
    const input = harness.frame.locator("#promptInput");

    await input.fill(LONG_PROMPT);
    await expect.poll(() => heightOf(input)).toBe(PANE.height * MAX_PANE_SHARE);
    expect(await overflows(input)).toBe(true);

    await page.setViewportSize(TALL_PANE);
    await expect.poll(() => heightOf(input)).toBe(TALL_PANE.height * MAX_PANE_SHARE);

    await page.setViewportSize(TINY_PANE);
    await expect.poll(() => heightOf(input)).toBe(EMPTY_HEIGHT_PX);
    harness.assertHealthy();
  });

  test("returns to its empty height after sending", async ({ page }) => {
    const harness = await mountWithWorker(page);
    const input = harness.frame.locator("#promptInput");

    await input.fill(LONG_PROMPT);
    await input.press("Enter");

    await expect(input).toHaveValue("");
    await expect.poll(() => heightOf(input)).toBe(EMPTY_HEIGHT_PX);
    harness.assertHealthy();
  });

  test("keeps the latest transcript entry in view while growing", async ({ page }) => {
    await page.setViewportSize(SCROLLING_PANE);
    const harness = await mountWithWorker(page);
    const input = harness.frame.locator("#promptInput");
    const stream = harness.frame.locator("#stream");
    await expect.poll(() => overflows(stream)).toBe(true);
    await stream.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });

    await input.fill(LONG_PROMPT);

    await expect.poll(() => heightOf(input)).toBeGreaterThan(EMPTY_HEIGHT_PX);
    await expect.poll(() => distanceFromBottom(stream)).toBeLessThan(1);
    harness.assertHealthy();
  });

  test("leaves the conversation picker at its top when the pane shrinks", async ({ page }) => {
    await page.setViewportSize(PANE);
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        conversation_id: null,
        available_conversations: MULTI_CONVERSATIONS,
      }),
    });
    const stream = harness.frame.locator("#stream");
    await harness.frame.locator("#stream .empty-browse-btn").click();
    await expect(harness.frame.locator("#stream .empty-picker-title")).toBeVisible();

    await page.setViewportSize(TINY_PANE);

    await expect.poll(() => overflows(stream)).toBe(true);
    // Resize observers report after layout, so let two frames pass before reading.
    await stream.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    expect(await stream.evaluate((el) => el.scrollTop)).toBe(0);
    harness.assertHealthy();
  });
});
