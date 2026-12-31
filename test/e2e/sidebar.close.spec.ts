import { expect, test } from "@playwright/test";
import { makePollPayload, WORKER_AUTH, WORKER_UI } from "./fixtures.ts";
import { mountSidebar } from "./host.ts";

const MIN_HIT_TARGET_PX = 24;

test.describe("worker tab close button", () => {
  test("keeps a click that spans a poll", async ({ page }) => {
    let polls = 0;
    const harness = await mountSidebar(page, {
      initialPoll: () => {
        polls += 1;
        return makePollPayload({
          // A new sequence number per poll makes every render change the tabs.
          workers: [
            { ...WORKER_AUTH, last_seq: polls },
            { ...WORKER_UI, last_seq: polls },
          ],
          active_worker_id: WORKER_AUTH.worker_id,
        });
      },
      onToolCall: (name, args) =>
        name === "close_worker"
          ? { structuredContent: { worker_id: args.worker_id, status: "closed" } }
          : undefined,
    });
    const tab = harness.frame.locator(`#switcher .pill[data-worker-id="${WORKER_UI.worker_id}"]`);
    const closeBtn = tab.locator(".pill-close");
    const label = tab.locator(".pill-select");

    await closeBtn.hover();
    await page.mouse.down();
    const labelAtPress = await label.getAttribute("aria-label");
    await expect.poll(() => label.getAttribute("aria-label")).not.toBe(labelAtPress);
    await page.mouse.up();

    await expect.poll(async () => (await harness.getToolCalls("close_worker")).length).toBe(1);
    harness.assertHealthy();
  });

  test("accepts clicks around the visible glyph without growing the tab", async ({ page }) => {
    const harness = await mountSidebar(page, {
      initialPoll: makePollPayload({
        workers: [WORKER_AUTH, WORKER_UI],
        active_worker_id: WORKER_AUTH.worker_id,
      }),
    });
    const closeBtn = harness.frame.locator("#switcher .pill .pill-close").first();
    await expect(closeBtn).toBeVisible();

    const misses = await closeBtn.evaluate((button, size) => {
      const box = button.getBoundingClientRect();
      const reach = size / 2 - 0.5;
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      const probes: Array<[number, number]> = [
        [x - reach, y],
        [x + reach, y],
        [x, y - reach],
        [x, y + reach],
      ];
      return probes.filter(([px, py]) => document.elementFromPoint(px, py) !== button).length;
    }, MIN_HIT_TARGET_PX);

    expect(misses).toBe(0);
    expect((await closeBtn.boundingBox())?.height).toBeLessThan(MIN_HIT_TARGET_PX);
    harness.assertHealthy();
  });
});
