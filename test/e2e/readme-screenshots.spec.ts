import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";

const SCRIPT = fileURLToPath(
  new URL("../../scripts/screenshots/capture-readme-screenshots.ts", import.meta.url),
);
const COMMITTED_DIR = fileURLToPath(new URL("../../docs/images", import.meta.url));
// Long enough for the script's own 30 s locator timeout to report first.
const SCRIPT_TIMEOUT_MS = 60_000;

// Nothing else runs the script, so sidebar markup changes would break it unnoticed.
test("screenshots:readme writes every README image", async ({ browserName }, testInfo) => {
  test.skip(browserName !== "chromium", "the script always launches Chromium");
  test.setTimeout(SCRIPT_TIMEOUT_MS);
  const outDir = testInfo.outputPath("images");

  await promisify(execFile)(process.execPath, [SCRIPT, outDir], { timeout: SCRIPT_TIMEOUT_MS });

  expect(fs.readdirSync(outDir).sort()).toEqual(fs.readdirSync(COMMITTED_DIR).sort());
  for (const name of fs.readdirSync(outDir)) {
    expect(fs.statSync(path.join(outDir, name)).size, name).toBeGreaterThan(0);
  }
});
