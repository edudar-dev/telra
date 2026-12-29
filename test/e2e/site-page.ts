import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "@playwright/test";

/** The website as visitors get it, served to a browser page without a server or network. */
export const SITE_URL = "https://telra.test/";

export interface SiteHarness {
  consoleErrors: string[];
  externalRequests: string[];
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
};

const siteModule = (file: string) => new URL(`../../site/${file}`, import.meta.url);

/** The files under `demo/`: freshly built ones, and the committed screenshots. */
async function demoFiles(): Promise<Map<string, Buffer>> {
  const { buildDemo } = await import(siteModule("build-demo.mjs").href);
  const built = fs.mkdtempSync(path.join(os.tmpdir(), "telra-site-demo-"));
  const files = new Map<string, Buffer>();
  try {
    buildDemo(pathToFileURL(`${built}/`));
    for (const directory of [siteModule("public/demo/"), pathToFileURL(`${built}/`)]) {
      for (const name of fs.readdirSync(directory)) {
        files.set(`/demo/${name}`, fs.readFileSync(new URL(name, directory)));
      }
    }
  } finally {
    fs.rmSync(built, { recursive: true, force: true });
  }
  return files;
}

export async function serveSite(page: Page): Promise<SiteHarness> {
  const { landingPage } = await import(siteModule("page.js").href);
  const files = await demoFiles();
  files.set("/", Buffer.from(landingPage()));
  const harness: SiteHarness = { consoleErrors: [], externalRequests: [] };

  page.on("console", (message) => {
    if (message.type() === "error") harness.consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => harness.consoleErrors.push(error.message));
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== new URL(SITE_URL).origin) {
      harness.externalRequests.push(url.href);
      return route.abort();
    }
    const body = files.get(url.pathname);
    if (!body) return route.fulfill({ status: 404 });
    const contentType = CONTENT_TYPES[path.extname(url.pathname) || ".html"];
    return route.fulfill({ body, contentType });
  });
  return harness;
}
