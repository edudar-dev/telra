import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { findVersionMismatches } from "../scripts/check-version.ts";
import { assembleSidebarHtml } from "../src/sidebar-html.ts";
import { resolveBuildInfo, VERSION } from "../src/version.ts";
import { createSidebarHarness } from "./helpers/sidebar-harness.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageVersion = (
  JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string }
).version;
// The checkout running the tests is a release only when its commit is tagged.
const displayedVersion = resolveBuildInfo({ version: packageVersion, env: {} }).version;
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
  it("is read from package.json at runtime, marked -dev away from its tag", () => {
    assert.ok([packageVersion, `${packageVersion}-dev`].includes(VERSION), VERSION);
    assert.equal(VERSION, displayedVersion);
  });

  it("is reported by the MCP server", () => {
    const request = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
    const output = execFileSync(process.execPath, [path.join(ROOT, "src/mcp-server.ts")], {
      input: `${JSON.stringify(request)}\n`,
      encoding: "utf8",
      timeout: 10_000,
    });
    const reply = JSON.parse(output) as { result: { serverInfo: { version: string } } };
    assert.equal(reply.result.serverInfo.version, displayedVersion);
  });

  it("is injected into the sidebar script", () => {
    assert.ok(assembleSidebarHtml().includes(`const APP_VERSION = "${displayedVersion}";`));
  });

  it("sends package version in ui/initialize when APP_VERSION is injected", () => {
    const harness = createSidebarHarness();
    const init = harness.postedMessages.find((m) => m.method === "ui/initialize");
    const appInfo = init?.params?.appInfo as { name?: string; version?: string } | undefined;
    assert.equal(appInfo?.name, "telra");
    assert.equal(appInfo?.version, displayedVersion);
    assert.equal(harness.getEl("warningsBar").textContent, "");
  });

  it("falls back safely in ui/initialize when APP_VERSION is omitted by an older server", () => {
    const declaration = `const APP_VERSION = ${JSON.stringify(displayedVersion)};`;
    const assembled = assembleSidebarHtml();
    assert.ok(assembled.includes(declaration));
    const legacyHtml = assembled.replace(declaration, "");
    const harness = createSidebarHarness({ html: legacyHtml });
    const init = harness.postedMessages.find((m) => m.method === "ui/initialize");
    const appInfo = init?.params?.appInfo as { name?: string; version?: string } | undefined;
    assert.equal(appInfo?.name, "telra");
    assert.equal(appInfo?.version, "0.0.0");
    assert.equal(harness.getEl("warningsBar").textContent, "");
  });

  it("snapshots sidebar HTML at MCP server startup instead of re-reading after updates", {
    timeout: 10_000,
  }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-mcp-snapshot-"));
    fixtures.push(dir);
    const sidebarFile = path.join(dir, "sidebar.html");
    const initialHtml = "<!doctype html><html><body>v1-snapshot</body></html>";
    fs.writeFileSync(sidebarFile, initialHtml);

    const child = spawn(process.execPath, [path.join(ROOT, "src/mcp-server.ts")], {
      env: { ...process.env, TELRA_SIDEBAR_HTML: sidebarFile },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const rl = readline.createInterface({ input: child.stdout });
    const nextReply = () =>
      new Promise<{ id: number; result?: { contents?: Array<{ text?: string }> } }>((resolve) => {
        rl.once("line", (line) => resolve(JSON.parse(line)));
      });
    try {
      const readReq = (id: number) =>
        `${JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "resources/read",
          params: { uri: "ui://telra/sidebar.html" },
        })}\n`;

      const firstReply = nextReply();
      child.stdin.write(readReq(1));
      assert.equal((await firstReply).result?.contents?.[0]?.text, initialHtml);

      fs.writeFileSync(sidebarFile, "<!doctype html><html><body>v2-updated</body></html>");

      const secondReply = nextReply();
      child.stdin.write(readReq(2));
      assert.equal((await secondReply).result?.contents?.[0]?.text, initialHtml);
    } finally {
      rl.close();
      child.stdin.end();
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      const killer = setTimeout(() => child.kill(), 2000);
      await closed;
      clearTimeout(killer);
    }
  });

  it("responds to initialize and errors on resources/read if startup sidebar is missing", () => {
    const missing = path.join(os.tmpdir(), "telra-missing-sidebar", "sidebar.html");
    const requests = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "resources/read",
        params: { uri: "ui://telra/sidebar.html" },
      },
    ];
    const output = execFileSync(process.execPath, [path.join(ROOT, "src/mcp-server.ts")], {
      env: { ...process.env, TELRA_SIDEBAR_HTML: missing },
      input: `${requests.map((r) => JSON.stringify(r)).join("\n")}\n`,
      encoding: "utf8",
      timeout: 10_000,
    });
    const replies = output
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            id: number;
            result?: { serverInfo?: { version: string } };
            error?: { code: number; message: string };
          },
      );
    assert.equal(replies.find((r) => r.id === 1)?.result?.serverInfo?.version, displayedVersion);
    assert.equal(replies.find((r) => r.id === 2)?.error?.code, -32603);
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
