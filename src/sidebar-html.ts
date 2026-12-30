import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type BuildInfo, getBuildInfo } from "./version.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_UI_DIR = path.resolve(__dirname, "..", "ui");

export const STYLE_FILES = [
  "styles/tokens.css",
  "styles/topbar.css",
  "styles/popovers.css",
  "styles/context-popover.css",
  "styles/conversation-picker.css",
  "styles/stream.css",
  "styles/permission-card.css",
  "styles/markdown.css",
  "styles/buttons.css",
  "styles/composer-footer.css",
  "styles/about.css",
] as const;

export const SCRIPT_FILES = [
  "scripts/format.js",
  "scripts/constants.js",
  "scripts/markdown.js",
  "scripts/mentions.js",
  "scripts/bridge.js",
  "scripts/theme.js",
  "scripts/state.js",
  "scripts/dom.js",
  "scripts/about.js",
  "scripts/switcher.js",
  "scripts/menu-keys.js",
  "scripts/context-popover.js",
  "scripts/model-popover.js",
  "scripts/mention-popover.js",
  "scripts/config-bar.js",
  "scripts/prompt.js",
  "scripts/dom-patch.js",
  "scripts/conversation-picker.js",
  "scripts/empty-stream.js",
  "scripts/stream-entries.js",
  "scripts/permission-cards.js",
  "scripts/stream.js",
  "scripts/composer.js",
  "scripts/poller.js",
  "scripts/boot.js",
] as const;

/**
 * Strip ES module import/export syntax so standalone testable JS modules can be
 * concatenated cleanly inside the single self-contained MCP App inline <script>.
 */
export function stripModuleSyntax(code: string): string {
  return code
    .replace(/^\s*import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "")
    .trim();
}

export interface AssembleSidebarOptions {
  buildInfo?: Partial<BuildInfo>;
}

export function assembleSidebarHtml(
  uiDir = DEFAULT_UI_DIR,
  options: AssembleSidebarOptions = {},
): string {
  const templatePath = path.join(uiDir, "template.html");
  const template = fs.readFileSync(templatePath, "utf8");

  const styles = STYLE_FILES.map((relPath) =>
    fs.readFileSync(path.join(uiDir, relPath), "utf8").trim(),
  ).join("\n\n");

  const scriptBody = SCRIPT_FILES.map((relPath) =>
    stripModuleSyntax(fs.readFileSync(path.join(uiDir, relPath), "utf8")),
  ).join("\n\n");

  const defaults = getBuildInfo();
  const buildInfo: BuildInfo = {
    version: options.buildInfo?.version ?? defaults.version,
    buildId: options.buildInfo?.buildId ?? defaults.buildId,
    buildDate: options.buildInfo?.buildDate ?? defaults.buildDate,
  };

  const wrappedScript = `(() => {\nconst APP_VERSION = ${JSON.stringify(buildInfo.version)};\nconst APP_BUILD_ID = ${JSON.stringify(buildInfo.buildId)};\nconst APP_BUILD_DATE = ${JSON.stringify(buildInfo.buildDate)};\n\n${scriptBody}\n})();`;

  return template.replace("{{STYLES}}", () => styles).replace("{{SCRIPT}}", () => wrappedScript);
}

/**
 * Resolve and read the self-contained sidebar HTML document.
 *
 * Supports:
 * - Unset override: dynamically assemble from DEFAULT_UI_DIR.
 * - Directory path override: dynamically assemble from that directory.
 * - Existing file path override: read that HTML file directly.
 * - Legacy `<dir>/sidebar.html` path when `sidebar.html` is absent but `<dir>/template.html`
 *   exists: dynamically assemble from `<dir>`.
 */
export function readSidebarHtml(overridePath = process.env.TELRA_SIDEBAR_HTML): string {
  const trimmed = overridePath?.trim();
  if (!trimmed) {
    return assembleSidebarHtml(DEFAULT_UI_DIR);
  }
  if (fs.existsSync(trimmed)) {
    const stat = fs.statSync(trimmed);
    if (stat.isDirectory()) {
      const legacyFile = path.join(trimmed, "sidebar.html");
      if (!fs.existsSync(path.join(trimmed, "template.html")) && fs.existsSync(legacyFile)) {
        return fs.readFileSync(legacyFile, "utf8");
      }
      return assembleSidebarHtml(trimmed);
    }
    return fs.readFileSync(trimmed, "utf8");
  }
  if (
    path.basename(trimmed) === "sidebar.html" &&
    fs.existsSync(path.join(path.dirname(trimmed), "template.html"))
  ) {
    return assembleSidebarHtml(path.dirname(trimmed));
  }
  return fs.readFileSync(trimmed, "utf8");
}
