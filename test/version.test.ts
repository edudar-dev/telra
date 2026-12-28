import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { findVersionMismatches } from "../scripts/check-version.ts";
import { assembleSidebarHtml } from "../src/sidebar-html.ts";
import { VERSION } from "../src/version.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageVersion = (
  JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string }
).version;
const fixtures: string[] = [];

function makeRoot(versions: { pkg: string; plugin: string; lock: string }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-version-"));
  fixtures.push(dir);
  const write = (name: string, value: unknown) =>
    fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  write("package.json", { version: versions.pkg });
  write("plugin.json", { version: versions.plugin });
  write("package-lock.json", {
    version: versions.lock,
    packages: { "": { version: versions.lock } },
  });
  return dir;
}

after(() => {
  for (const dir of fixtures) fs.rmSync(dir, { recursive: true, force: true });
});

describe("release version", () => {
  it("is read from package.json at runtime", () => {
    assert.equal(VERSION, packageVersion);
  });

  it("is reported by the MCP server", () => {
    const request = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
    const output = execFileSync(process.execPath, [path.join(ROOT, "src/mcp-server.ts")], {
      input: `${JSON.stringify(request)}\n`,
      encoding: "utf8",
      timeout: 10_000,
    });
    const reply = JSON.parse(output) as { result: { serverInfo: { version: string } } };
    assert.equal(reply.result.serverInfo.version, packageVersion);
  });

  it("is injected into the sidebar script", () => {
    assert.ok(assembleSidebarHtml().includes(`const APP_VERSION = "${packageVersion}";`));
  });

  it("matches every manifest and lockfile in this repository", () => {
    assert.deepEqual(findVersionMismatches(ROOT), []);
  });

  it("accepts matching manifests and tag", () => {
    const root = makeRoot({ pkg: "1.2.3", plugin: "1.2.3", lock: "1.2.3" });
    assert.deepEqual(findVersionMismatches(root, "v1.2.3"), []);
  });

  it("reports a lockfile missing either version field", () => {
    const root = makeRoot({ pkg: "1.2.3", plugin: "1.2.3", lock: "1.2.3" });
    const lock = path.join(root, "package-lock.json");
    for (const contents of [{ version: "1.2.3" }, { packages: { "": { version: "1.2.3" } } }]) {
      fs.writeFileSync(lock, JSON.stringify(contents));
      assert.match(findVersionMismatches(root).join("\n"), /package-lock\.json.*undefined/);
    }
  });

  it("reports each file and tag that disagrees", () => {
    const root = makeRoot({ pkg: "1.2.3", plugin: "1.2.2", lock: "1.2.1" });
    const mismatches = findVersionMismatches(root, "v1.3.0");
    assert.equal(mismatches.length, 4);
    assert.match(mismatches.join("\n"), /plugin\.json.*1\.2\.2/);
    assert.match(mismatches.join("\n"), /package-lock\.json.*1\.2\.1/);
    assert.match(mismatches.join("\n"), /v1\.3\.0/);
  });
});
