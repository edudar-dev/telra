import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  assembleSidebarHtml,
  DEFAULT_UI_DIR,
  readSidebarHtml,
  SCRIPT_FILES,
  STYLE_FILES,
  stripModuleSyntax,
} from "../../src/sidebar-html.ts";

describe("sidebar HTML assembly", () => {
  it("assembles a self-contained HTML document with valid inline JS and no external runtime fetches", () => {
    const html = assembleSidebarHtml();
    assert.match(html, /^<!doctype html>/i);
    assert.ok(html.includes("<style>"));
    assert.ok(html.includes("<script>"));
    assert.doesNotMatch(html, /\{\{STYLES\}\}/);
    assert.doesNotMatch(html, /\{\{SCRIPT\}\}/);
    assert.doesNotMatch(html, /<link\s+rel="stylesheet"/);
    assert.doesNotMatch(html, /<script\s+src=/);

    // Every style and script module contributes to the assembled document
    assert.ok(STYLE_FILES.length >= 5);
    assert.ok(SCRIPT_FILES.length >= 10);

    // Inline script must parse cleanly as valid JavaScript
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    const script = match?.[1];
    assert.ok(script, "expected inline <script> block");
    assert.doesNotThrow(() => new Function(script));
    // No stray ES module syntax left inside the IIFE
    assert.doesNotMatch(script, /^\s*import\s+/m);
    assert.doesNotMatch(script, /^\s*export\s+/m);
  });

  it("strips single-line, multi-line, and named ES module syntax cleanly", () => {
    const sample = [
      `import { a, b } from "./format.js";`,
      `import {`,
      `  c,`,
      `  d,`,
      `} from "./state.js";`,
      `export const X = 1;`,
      `export function greet(name) { return name; }`,
      `export async function run() { return 2; }`,
    ].join("\n");

    const stripped = stripModuleSyntax(sample);
    assert.doesNotMatch(stripped, /\bimport\b/);
    assert.doesNotMatch(stripped, /\bexport\b/);
    assert.match(stripped, /const X = 1;/);
    assert.match(stripped, /function greet\(name\)/);
    assert.match(stripped, /async function run\(\)/);
  });

  it("supports TELRA_SIDEBAR_HTML pointing to a custom file, modular directory, or legacy sidebar.html", () => {
    const prev = process.env.TELRA_SIDEBAR_HTML;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-sidebar-test-"));
    try {
      // 1) Custom single HTML file override
      const customFile = path.join(tmpDir, "custom.html");
      fs.writeFileSync(customFile, "<!doctype html><html><body>custom-override</body></html>");
      process.env.TELRA_SIDEBAR_HTML = customFile;
      assert.equal(readSidebarHtml(), "<!doctype html><html><body>custom-override</body></html>");

      // 2) Directory pointing to modular ui/ root
      process.env.TELRA_SIDEBAR_HTML = DEFAULT_UI_DIR;
      assert.equal(readSidebarHtml(), assembleSidebarHtml(DEFAULT_UI_DIR));

      // 3) Legacy directory containing sidebar.html (no template.html)
      const legacyDir = path.join(tmpDir, "legacy-ui");
      fs.mkdirSync(legacyDir);
      fs.writeFileSync(path.join(legacyDir, "sidebar.html"), "<html>legacy-sidebar</html>");
      process.env.TELRA_SIDEBAR_HTML = legacyDir;
      assert.equal(readSidebarHtml(), "<html>legacy-sidebar</html>");

      // 4) Legacy `<uiDir>/sidebar.html` path falls back to modular assembly
      process.env.TELRA_SIDEBAR_HTML = path.join(DEFAULT_UI_DIR, "sidebar.html");
      assert.equal(readSidebarHtml(), assembleSidebarHtml(DEFAULT_UI_DIR));

      // 5) Unset env falls back to default modular assembly
      delete process.env.TELRA_SIDEBAR_HTML;
      assert.equal(readSidebarHtml(), assembleSidebarHtml());
    } finally {
      if (prev === undefined) {
        delete process.env.TELRA_SIDEBAR_HTML;
      } else {
        process.env.TELRA_SIDEBAR_HTML = prev;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("injects APP_VERSION, APP_BUILD_ID, and APP_BUILD_DATE into assembled sidebar HTML", () => {
    const html = assembleSidebarHtml(undefined, {
      buildInfo: {
        version: "9.8.7",
        buildId: "deadbee",
        buildDate: "2026-12-27T11:30:00.000Z",
      },
    });
    assert.ok(html.includes('const APP_VERSION = "9.8.7";'));
    assert.ok(html.includes('const APP_BUILD_ID = "deadbee";'));
    assert.ok(html.includes('const APP_BUILD_DATE = "2026-12-27T11:30:00.000Z";'));
    assert.ok(html.includes('<dialog id="aboutDialog"'));
    const dialogTag = html.match(/<dialog id="aboutDialog"[^>]*>/)?.[0] ?? "";
    assert.ok(dialogTag.includes('closedby="any"'));
    assert.ok(dialogTag.includes('aria-labelledby="aboutDialogTitle"'));
    assert.ok(!dialogTag.includes('role="dialog"'));
    assert.ok(!dialogTag.includes("aria-modal"));
  });
});
