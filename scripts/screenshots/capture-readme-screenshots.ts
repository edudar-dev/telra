import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "@playwright/test";
import {
  AUTH_EVENTS,
  makePollPayload,
  PENDING_PERMISSIONS,
  PERMISSION_EVENTS,
  THEME_PRESETS,
  WORKER_AUTH,
  WORKER_DB,
  WORKER_UI,
} from "../../test/e2e/fixtures.ts";
import { mountSidebar, SIDEBAR_VERSION, type SidebarHarness } from "../../test/e2e/host.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// The test passes a temporary directory so it leaves the committed images alone.
const OUT_DIR = path.resolve(process.argv[2] ?? path.join(__dirname, "..", "..", "docs", "images"));

const HERO_WORKERS = [WORKER_AUTH, WORKER_UI, WORKER_DB];
const HERO_EVENTS = AUTH_EVENTS.slice(0, 8);

const HEALTHY_DIAGNOSTICS = {
  mcp_version: SIDEBAR_VERSION,
  daemon_version: SIDEBAR_VERSION,
  daemon_ok: true,
  daemon_pid: 4242,
  daemon_started_at: "2026-12-27T11:45:00.000Z",
};

const PERMISSION_WORKERS = [WORKER_DB, WORKER_AUTH, WORKER_UI];

function assertCleanHarness(name: string, harness: SidebarHarness): void {
  if (harness.consoleErrors.length > 0) {
    throw new Error(`${name}: console errors: ${harness.consoleErrors.join("; ")}`);
  }
  if (harness.pageErrors.length > 0) {
    throw new Error(`${name}: page errors: ${harness.pageErrors.join("; ")}`);
  }
  if (harness.externalRequests.length > 0) {
    throw new Error(
      `${name}: unexpected external requests: ${harness.externalRequests.join("; ")}`,
    );
  }
}

async function prepareHero(
  page: Page,
  hostContext: Record<string, unknown>,
): Promise<SidebarHarness> {
  const harness = await mountSidebar(page, {
    hostContext,
    initialPoll: makePollPayload({
      workers: HERO_WORKERS,
      active_worker_id: WORKER_AUTH.worker_id,
      events: HERO_EVENTS,
      next_seq: 9,
    }),
  });
  await harness.frame.locator(".work-group > summary").click();
  await harness.frame.locator(".thought > summary").click();
  await harness.frame.locator(".diff-add").waitFor({ state: "visible" });
  await harness.frame.locator(".thought-body").waitFor({ state: "visible" });
  // Keep pointer clear of tabs/buttons so no hover highlight appears.
  await page.mouse.move(0, 0);
  await harness.frame.locator("#stream").evaluate((el) => {
    el.scrollTop = 0;
  });
  return harness;
}

interface CaptureSpec {
  filename: string;
  height: number;
  hostContext: Record<string, unknown>;
  run: (page: Page) => Promise<SidebarHarness>;
}

const CAPTURES: CaptureSpec[] = [
  {
    filename: "sidebar-dark.png",
    height: 800,
    hostContext: THEME_PRESETS.defaultDark,
    run: (page) => prepareHero(page, THEME_PRESETS.defaultDark),
  },
  {
    filename: "sidebar-light.png",
    height: 800,
    hostContext: THEME_PRESETS.defaultLight,
    run: (page) => prepareHero(page, THEME_PRESETS.defaultLight),
  },
  {
    filename: "permission-card.png",
    height: 600,
    hostContext: THEME_PRESETS.defaultDark,
    run: async (page) => {
      const harness = await mountSidebar(page, {
        hostContext: THEME_PRESETS.defaultDark,
        initialPoll: makePollPayload({
          workers: PERMISSION_WORKERS,
          active_worker_id: WORKER_DB.worker_id,
          events: PERMISSION_EVENTS,
          pending_permissions: PENDING_PERMISSIONS,
          next_seq: 7,
        }),
      });
      await harness.frame.locator(".work-group > summary").click();
      await harness.frame.locator(".perm-card").waitFor({ state: "visible" });
      await page.mouse.move(0, 0);
      return harness;
    },
  },
  {
    filename: "model-popover.png",
    height: 660,
    hostContext: THEME_PRESETS.defaultDark,
    run: async (page) => {
      const harness = await mountSidebar(page, {
        hostContext: THEME_PRESETS.defaultDark,
        initialPoll: makePollPayload({
          workers: HERO_WORKERS,
          active_worker_id: WORKER_AUTH.worker_id,
          events: HERO_EVENTS,
          next_seq: 9,
        }),
      });
      await harness.frame.locator("#modelPickerBtn").click();
      await harness.frame
        .locator("#modelPopover")
        .getByRole("menuitemradio", { name: /Gemini Neon/ })
        .hover();
      const flyout = harness.frame.locator(".effort-flyout.open");
      await flyout.waitFor({ state: "visible" });
      const box = await flyout.boundingBox();
      const vp = page.viewportSize();
      if (
        !box ||
        !vp ||
        box.y < 0 ||
        box.x < 0 ||
        box.y + box.height > vp.height ||
        box.x + box.width > vp.width
      ) {
        throw new Error(
          `model-popover.png: effort flyout clipped (${JSON.stringify(box)} vs ${JSON.stringify(vp)})`,
        );
      }
      return harness;
    },
  },
  {
    filename: "about-dialog.png",
    height: 640,
    hostContext: THEME_PRESETS.defaultDark,
    run: async (page) => {
      const harness = await mountSidebar(page, {
        hostContext: THEME_PRESETS.defaultDark,
        initialPoll: makePollPayload({
          workers: HERO_WORKERS,
          active_worker_id: WORKER_AUTH.worker_id,
          events: HERO_EVENTS,
          next_seq: 9,
          diagnostics: HEALTHY_DIAGNOSTICS,
        }),
      });
      await harness.frame.locator("#aboutBtn").click();
      await harness.frame.locator("#aboutDialog").waitFor({ state: "visible" });
      await page.mouse.move(0, 0);
      return harness;
    },
  },
];

async function main(): Promise<void> {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const browser = await chromium.launch();
  try {
    for (const spec of CAPTURES) {
      const context = await browser.newContext({
        viewport: { width: 480, height: spec.height },
        deviceScaleFactor: 2,
        reducedMotion: "reduce",
        timezoneId: "UTC",
        locale: "en-US",
        colorScheme: spec.hostContext.theme === "light" ? "light" : "dark",
      });
      try {
        const page = await context.newPage();
        const harness = await spec.run(page);
        assertCleanHarness(spec.filename, harness);
        const target = path.join(OUT_DIR, spec.filename);
        await page.screenshot({ path: target, animations: "disabled" });
        const stats = fs.statSync(target);
        console.log(`${spec.filename} (${Math.round(stats.size / 1024)} KB)`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}

await main();
