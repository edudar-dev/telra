import fs from "node:fs";
import { assembleSidebarHtml } from "../../src/sidebar-html.ts";

const MANIFEST_FILES = [
  "package.json",
  "plugin.json",
  ".codex-plugin/plugin.json",
  ".codex-plugin/mcp.json",
  "hooks.json",
  "mcp_config.json",
  "tsconfig.json",
  "biome.json",
] as const;

for (const file of MANIFEST_FILES) {
  JSON.parse(fs.readFileSync(file, "utf8"));
}

const pkg = JSON.parse(fs.readFileSync("package.json", "utf8")) as {
  dependencies?: Record<string, string>;
};
if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
  throw new Error("Expected zero runtime dependencies in package.json");
}

const html = assembleSidebarHtml();
const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
if (scripts.length === 0) {
  throw new Error("No <script> block found in assembled sidebar HTML");
}
for (const [, code] of scripts) {
  if (code === undefined) {
    throw new Error("Matched <script> block had no body");
  }
  new Function(code);
}
