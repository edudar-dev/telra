// The screenshots the website shows without scripts, taken from its own demo.
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { SITE_URL, serveSite } from "../test/e2e/site-page.ts";
import { FIXED_NOW_MS } from "../test/e2e/fixtures.ts";

// The size of the sidebar's place in the page at its widest column.
const PANE = { width: 512, height: 720 };

const browser = await chromium.launch();
try {
  for (const colorScheme of ["light", "dark"] as const) {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 900 },
      colorScheme,
      reducedMotion: "reduce",
      timezoneId: "UTC",
      locale: "en-US",
    });
    await page.clock.setFixedTime(new Date(FIXED_NOW_MS));
    const site = await serveSite(page);
    await page.goto(SITE_URL);
    await page.locator("#sidebar .pane").scrollIntoViewIfNeeded();
    await page.locator("#sidebar .pane.live").waitFor();
    const frame = page.locator("#sidebar iframe");
    await frame.evaluate((element, size) => {
      element.style.width = `${size.width}px`;
      element.style.height = `${size.height}px`;
      const pane = element.parentElement as HTMLElement;
      pane.style.cssText = `position:fixed;z-index:1;left:0;top:0;width:${size.width}px;height:${size.height}px;border:0;border-radius:0`;
    }, PANE);
    await frame.contentFrame().locator("#switcher .pill").first().waitFor();
    const target = fileURLToPath(
      new URL(`../site/public/demo/sidebar-${colorScheme}.png`, import.meta.url),
    );
    await frame.screenshot({ path: target, animations: "disabled" });
    // On the first run there is no screenshot yet for the page to load.
    const errors = site.consoleErrors.filter(
      (error) => !error.startsWith("Failed to load resource"),
    );
    if (errors.length > 0) throw new Error(errors.join("; "));
    console.log(`wrote ${target}`);
    await page.close();
  }
} finally {
  await browser.close();
}
