import fs from "node:fs";
import path from "node:path";
import { expect, type FrameLocator, test } from "@playwright/test";
import { AUTH_EVENTS, type MockWorker, makePollPayload, THEME_PRESETS } from "./fixtures.ts";
import { mountSidebar } from "./host.ts";

const w = (
  worker_id: string,
  name: string,
  status: MockWorker["status"],
  model: string,
  thought_level: string,
  last_seq: number,
  extra: Partial<MockWorker> = {},
): MockWorker => ({
  worker_id,
  name,
  status,
  model,
  thought_level,
  mode: "default",
  last_seq,
  ...extra,
});

const NESTED_WORKERS: MockWorker[] = [
  w("w-impl-1", "impl", "idle", "gemini-helium", "high", 8, { mode: "auto", depth: 0 }),
  w("w-docs-4", "docs", "idle", "gemini-neon", "low", 2, { mode: "auto", depth: 0 }),
  w("w-rev-2", "reviewer", "running", "gemini-neon", "medium", 3, {
    parent_worker_id: "w-impl-1",
    depth: 1,
  }),
  w("w-vis-3", "visual", "needs_permission", "gemini-carbon", "low", 1, {
    parent_worker_id: "w-rev-2",
    depth: 2,
  }),
];

async function assertTabGeometry(frame: FrameLocator) {
  const result = await frame.locator("#switcher").evaluate((switcher) => {
    const bounds = switcher.getBoundingClientRect();
    const tabs = Array.from(switcher.querySelectorAll<HTMLElement>(".pill"));
    const issues: string[] = [];
    const rects = tabs.map((tab) => {
      const rect = tab.getBoundingClientRect();
      const id = tab.dataset.workerId ?? "unknown";
      if (rect.width <= 0 || rect.height <= 0) issues.push(`${id}: non-positive size`);
      if (rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1) {
        issues.push(`${id}: vertical clipping`);
      }
      const cue = tab.querySelector<HTMLElement>(".pill-tree-cue");
      if (tab.hasAttribute("data-depth")) {
        const cr = cue?.getBoundingClientRect();
        if (!cr || cr.width <= 0 || cr.height <= 0) issues.push(`${id}: missing cue`);
        else if (cr.left < rect.left - 1 || cr.right > rect.right + 1) {
          issues.push(`${id}: cue clipped`);
        }
      } else if (cue) {
        issues.push(`${id}: unexpected cue on flat tab`);
      }
      return { id, rect };
    });

    for (let i = 1; i < rects.length; i += 1) {
      const prev = rects[i - 1];
      const curr = rects[i];
      if (!prev || !curr) continue;
      if (prev.rect.right > curr.rect.left + 0.5) {
        issues.push(`${prev.id} overlaps ${curr.id}`);
      }
      if (Math.abs(prev.rect.height - curr.rect.height) > 1) {
        issues.push(`${prev.id}/${curr.id} height mismatch`);
      }
    }
    return {
      tabCount: tabs.length,
      scrollWidth: switcher.scrollWidth,
      clientWidth: switcher.clientWidth,
      issues,
    };
  });
  expect(result.tabCount).toBeGreaterThan(0);
  expect(result.issues, result.issues.join("; ")).toEqual([]);
  return result;
}

async function maybeCaptureTopbar(frame: FrameLocator, fileName: string) {
  const dir = process.env.TELRA_TREE_CAPTURE_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await frame
    .locator("#topbar")
    .screenshot({ path: path.join(dir, fileName), animations: "disabled" });
}

test.describe("Telra sidebar worker tree hierarchy", () => {
  for (const { name, hostContext, themeAttr } of [
    { name: "dark", hostContext: THEME_PRESETS.defaultDark, themeAttr: "dark" },
    { name: "light", hostContext: THEME_PRESETS.defaultLight, themeAttr: "light" },
  ] as const) {
    test(`renders depth-first nested tabs cleanly in ${name} theme`, async ({ page }) => {
      // Wide enough to display all 4 tabs without horizontal scroll fade.
      await page.setViewportSize({ width: 900, height: 220 });
      const harness = await mountSidebar(page, {
        hostContext,
        initialPoll: makePollPayload({
          workers: NESTED_WORKERS,
          active_worker_id: "w-rev-2",
          events: AUTH_EVENTS.slice(0, 3),
          next_seq: 4,
        }),
      });
      await expect(harness.frame.locator("html")).toHaveAttribute("data-theme", themeAttr);
      const tabs = harness.frame.locator("#switcher .pill");
      await expect(tabs).toHaveCount(4);
      expect(
        await tabs.evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.workerId)),
      ).toEqual(["w-impl-1", "w-rev-2", "w-vis-3", "w-docs-4"]);

      await expect(tabs.nth(0)).not.toHaveAttribute("data-depth", /.+/);
      await expect(tabs.nth(0).locator(".pill-select")).toHaveAttribute(
        "aria-label",
        "impl · idle · seq 8",
      );
      await expect(tabs.nth(3)).not.toHaveAttribute("data-depth", /.+/);
      await expect(tabs.nth(3).locator(".pill-select")).toHaveAttribute(
        "aria-label",
        "docs · idle · seq 2",
      );

      await expect(tabs.nth(1)).toHaveAttribute("data-depth", "1");
      await expect(tabs.nth(1).locator(".pill-tree-cue")).toHaveText("↳");
      await expect(tabs.nth(1).locator(".pill-select")).toHaveAttribute(
        "aria-label",
        "reviewer · child of impl · running · seq 3",
      );
      await expect(tabs.nth(2)).toHaveAttribute("data-depth", "2");
      await expect(tabs.nth(2).locator(".pill-tree-cue")).toHaveText("↳↳");
      await expect(tabs.nth(2).locator(".pill-select")).toHaveAttribute(
        "aria-label",
        "visual · child of reviewer · needs_permission · seq 1",
      );

      const geom = await assertTabGeometry(harness.frame);
      expect(geom.scrollWidth).toBeLessThanOrEqual(geom.clientWidth + 1);
      await harness.assertNoHorizontalOverflow();
      await maybeCaptureTopbar(harness.frame, `tree-tabs-${name}.png`);
      harness.assertHealthy();
    });
  }

  test("promotes grandchild to top level when middle parent is closed", async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 220 });
    let closedMiddle = false;
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: () =>
        makePollPayload({
          workers: NESTED_WORKERS.map((worker) =>
            closedMiddle && worker.worker_id === "w-rev-2"
              ? { ...worker, status: "closed" }
              : worker,
          ),
          active_worker_id: closedMiddle ? "w-impl-1" : "w-rev-2",
          events: AUTH_EVENTS.slice(0, 2),
          next_seq: 3,
        }),
      onToolCall: (name, args) => {
        if (name === "close_worker" && args.worker_id === "w-rev-2") {
          closedMiddle = true;
          return { structuredContent: { ok: true } };
        }
        return undefined;
      },
    });
    const tabs = harness.frame.locator("#switcher .pill");
    await expect(tabs).toHaveCount(4);
    await tabs.nth(1).locator(".pill-close").click();
    await expect(tabs).toHaveCount(3);
    expect(
      await tabs.evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.workerId)),
    ).toEqual(["w-impl-1", "w-docs-4", "w-vis-3"]);
    await expect(tabs.nth(2)).not.toHaveAttribute("data-depth", /.+/);
    await expect(tabs.nth(2).locator(".pill-tree-cue")).toHaveCount(0);
    await expect(tabs.nth(2).locator(".pill-select")).toHaveAttribute(
      "aria-label",
      "visual · needs_permission · seq 1",
    );
    await assertTabGeometry(harness.frame);
    await harness.assertNoHorizontalOverflow();
    await maybeCaptureTopbar(harness.frame, "tree-tabs-promoted-dark.png");
    harness.assertHealthy();
  });

  test("handles cyclic parent references cleanly without dropping tabs", async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 220 });
    const harness = await mountSidebar(page, {
      hostContext: THEME_PRESETS.defaultDark,
      initialPoll: makePollPayload({
        workers: [
          w("w-a", "alpha", "running", "gemini-neon", "medium", 1, {
            parent_worker_id: "w-b",
            depth: 1,
          }),
          w("w-b", "beta", "idle", "gemini-helium", "low", 2, {
            parent_worker_id: "w-a",
            depth: 1,
          }),
        ],
        active_worker_id: "w-a",
      }),
    });
    const tabs = harness.frame.locator("#switcher .pill");
    await expect(tabs).toHaveCount(2);
    await expect(tabs.nth(0)).not.toHaveAttribute("data-depth", /.+/);
    await expect(tabs.nth(1)).toHaveAttribute("data-depth", "1");
    await expect(tabs.nth(1).locator(".pill-select")).toHaveAttribute(
      "aria-label",
      "beta · child of alpha · idle · seq 2",
    );
    await assertTabGeometry(harness.frame);
    harness.assertHealthy();
  });
});
