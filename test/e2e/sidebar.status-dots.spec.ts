import { expect, test } from "@playwright/test";
import { makePollPayload, WORKER_AUTH } from "./fixtures.ts";
import { mountSidebar } from "./host.ts";

const PULSING = "pulse";
const STILL = "none";

// Color says whether the worker needs attention; motion says whether it is busy.
const EXPECTED_DOTS = [
  { status: "running", token: "--success", animation: PULSING },
  { status: "steering", token: "--success", animation: PULSING },
  { status: "idle", token: "--success", animation: STILL },
  { status: "needs_permission", token: "--warning", animation: PULSING },
  { status: "error", token: "--danger", animation: STILL },
  { status: "starting", token: "--text-tertiary", animation: STILL },
] as const;

test.describe("Telra sidebar status dots", () => {
  test("colors and animates each worker status by what it means", async ({ page }) => {
    const workers = EXPECTED_DOTS.map(({ status }) => ({
      ...WORKER_AUTH,
      worker_id: `worker-${status}`,
      name: status,
      status,
    }));
    const harness = await mountSidebar(page, {
      initialPoll: () =>
        makePollPayload({ workers, active_worker_id: workers[0]?.worker_id ?? null }),
    });
    const dots = harness.frame.locator("#switcher .pill .dot");
    await expect(dots).toHaveCount(EXPECTED_DOTS.length);

    for (const { status, token, animation } of EXPECTED_DOTS) {
      const style = await harness.frame
        .locator(`#switcher .pill .dot.${status}`)
        .evaluate((dot, name) => {
          const probe = dot.ownerDocument.createElement("span");
          probe.style.backgroundColor = `var(${name})`;
          dot.ownerDocument.body.appendChild(probe);
          const expected = getComputedStyle(probe).backgroundColor;
          probe.remove();
          const { backgroundColor, animationName } = getComputedStyle(dot);
          return { backgroundColor, animationName, expected };
        }, token);
      expect(style.backgroundColor, status).toBe(style.expected);
      expect(style.animationName, status).toBe(animation);
    }
    harness.assertHealthy();
  });
});
