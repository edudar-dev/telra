import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { findVersionMismatches } from "../../scripts/release/check-version.ts";
import { assembleSidebarHtml } from "../../src/sidebar-html.ts";
import { resolveBuildInfo, VERSION } from "../../src/version.ts";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";
import { isolatedMcpEnv } from "../helpers/worker-test-utils.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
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
  fs.mkdirSync(path.join(dir, ".codex-plugin"));
  write(".codex-plugin/plugin.json", { version: versions.plugin });
  write("package-lock.json", {
    version: versions.lock,
    packages: { "": { version: versions.lock } },
  });
  return dir;
}

/** Sends `requests` to the MCP server and returns its output once it exits. */
function runMcpServer(requests: unknown[], extraEnv?: Record<string, string>): string {
  const { env, removeRuntimeDir } = isolatedMcpEnv(extraEnv);
  try {
    return execFileSync(process.execPath, [path.join(ROOT, "src/mcp-server.ts")], {
      env,
      input: `${requests.map((r) => JSON.stringify(r)).join("\n")}\n`,
      encoding: "utf8",
      timeout: 10_000,
    });
  } finally {
    removeRuntimeDir();
  }
}

after(() => {
  for (const dir of fixtures) fs.rmSync(dir, { recursive: true, force: true });
});

describe("build info", () => {
  it("resolves env overrides and falls back cleanly outside a git repo", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-nogit-"));
    try {
      const fallback = resolveBuildInfo({
        version: "1.2.3",
        cwd: tmpDir,
        env: {},
        fallbackDate: "2026-12-28T12:00:00.000Z",
      });
      assert.deepEqual(fallback, {
        version: "1.2.3-dev",
        buildId: "dev",
        buildDate: "2026-12-28T12:00:00.000Z",
      });

      const overridden = resolveBuildInfo({
        version: "1.2.3",
        cwd: tmpDir,
        env: { TELRA_BUILD_ID: " abc1234 ", TELRA_BUILD_DATE: " 2026-12-27T01:02:03Z " },
        fallbackDate: "2026-12-28T12:00:00.000Z",
      });
      assert.deepEqual(overridden, {
        version: "1.2.3-dev",
        buildId: "abc1234",
        buildDate: "2026-12-27T01:02:03Z",
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reads the stamp git archive leaves, below env overrides", () => {
    const install = fs.mkdtempSync(path.join(os.tmpdir(), "telra-stamped-"));
    try {
      fs.mkdirSync(path.join(install, "src"));
      const writeStamp = (commit: string, date: string, describe = "") =>
        fs.writeFileSync(
          path.join(install, "src", "build-stamp.json"),
          JSON.stringify({ commit, date, describe }),
        );
      const resolve = (env: NodeJS.ProcessEnv = {}) =>
        resolveBuildInfo({ version: "1.2.3", cwd: install, env, fallbackDate: "fallback" });

      writeStamp("0123456789abcdef0123456789abcdef01234567", "2026-12-20T10:00:00+01:00");
      assert.deepEqual(resolve(), {
        version: "1.2.3-dev",
        buildId: "0123456",
        buildDate: "2026-12-20T10:00:00+01:00",
      });
      assert.equal(resolve({ TELRA_BUILD_ID: "override" }).buildId, "override");

      const commit = "0123456789abcdef0123456789abcdef01234567";
      const versionFor = (describe: string) => {
        writeStamp(commit, "2026-12-20T10:00:00+01:00", describe);
        return resolve().version;
      };
      assert.equal(versionFor("v1.2.3"), "1.2.3");
      assert.equal(versionFor("v1.2.3-4-g0123456"), "1.2.3-dev");
      assert.equal(versionFor("v1.2.2"), "1.2.3-dev");

      // A checkout holds the placeholders git archive would have replaced.
      writeStamp("$Format:%H$", "$Format:%cI$");
      assert.deepEqual(resolve(), { version: "1.2.3-dev", buildId: "dev", buildDate: "fallback" });
    } finally {
      fs.rmSync(install, { recursive: true, force: true });
    }
  });

  it("shows the plain version only in a checkout of the matching tag", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "telra-tagged-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
          cwd: repo,
        });
      const commit = () => git("commit", "-q", "--no-gpg-sign", "--allow-empty", "-m", "x");
      const version = () => resolveBuildInfo({ version: "1.2.3", cwd: repo, env: {} }).version;
      git("init", "-q");
      commit();
      assert.equal(version(), "1.2.3-dev");
      git("tag", "--no-sign", "v1.2.2");
      assert.equal(version(), "1.2.3-dev");
      git("tag", "--no-sign", "v1.2.3");
      assert.equal(version(), "1.2.3");
      commit();
      assert.equal(version(), "1.2.3-dev");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("names a checkout's commit even when git cannot be run", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "telra-nogitbin-"));
    const searchPath = process.env.PATH;
    try {
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
          cwd: repo,
          encoding: "utf8",
        }).trim();
      git("-c", "init.defaultRefFormat=files", "init", "-q");
      git("commit", "-q", "--no-gpg-sign", "--allow-empty", "-m", "x");
      const commit = git("rev-parse", "HEAD");

      process.env.PATH = "";
      const { buildId } = resolveBuildInfo({ version: "1.2.3", cwd: repo, env: {} });
      assert.equal(buildId, commit.slice(0, 7));
    } finally {
      process.env.PATH = searchPath;
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("needs no git process to see a release tag", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "telra-notagbin-"));
    const searchPath = process.env.PATH;
    try {
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
          cwd: repo,
        });
      git("-c", "init.defaultRefFormat=files", "init", "-q");
      git("commit", "-q", "--no-gpg-sign", "--allow-empty", "-m", "x");
      git("tag", "--no-sign", "v1.2.3");

      process.env.PATH = "";
      const { version } = resolveBuildInfo({ version: "1.2.3", cwd: repo, env: {} });
      assert.equal(version, "1.2.3");
    } finally {
      process.env.PATH = searchPath;
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("asks git about a release tag whose object is packed", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "telra-packedtag-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
          cwd: repo,
        });
      git("init", "-q");
      git("commit", "-q", "--no-gpg-sign", "--allow-empty", "-m", "x");
      git("tag", "--no-sign", "-a", "-m", "release", "v1.2.3");
      git("repack", "-adq");
      git("prune-packed");
      assert.equal(resolveBuildInfo({ version: "1.2.3", cwd: repo, env: {} }).version, "1.2.3");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("ignores a repository that only contains the install directory", () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), "telra-outer-"));
    try {
      const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
      execFileSync("git", ["init", "-q"], { cwd: outer });
      execFileSync("git", [...identity, "commit", "-q", "--allow-empty", "-m", "x"], {
        cwd: outer,
      });
      const nested = path.join(outer, "plugin");
      fs.mkdirSync(nested);
      const info = resolveBuildInfo({ cwd: nested, env: {}, fallbackDate: "fallback" });
      assert.equal(info.buildId, "dev");
      assert.equal(info.buildDate, "fallback");
      assert.notEqual(resolveBuildInfo({ cwd: outer, env: {} }).buildId, "dev");
    } finally {
      fs.rmSync(outer, { recursive: true, force: true });
    }
  });
});

describe("release version", () => {
  it("is read from package.json at runtime, marked -dev away from its tag", () => {
    assert.ok([packageVersion, `${packageVersion}-dev`].includes(VERSION), VERSION);
    assert.equal(VERSION, displayedVersion);
  });

  it("is reported by the MCP server", () => {
    const request = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
    const output = runMcpServer([request]);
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

    const { env, removeRuntimeDir } = isolatedMcpEnv({ TELRA_SIDEBAR_HTML: sidebarFile });
    const child = spawn(process.execPath, [path.join(ROOT, "src/mcp-server.ts")], {
      env,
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
      removeRuntimeDir();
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
    const output = runMcpServer(requests, { TELRA_SIDEBAR_HTML: missing });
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
    assert.equal(mismatches.length, 5);
    assert.match(mismatches.join("\n"), /\.codex-plugin\/plugin\.json.*1\.2\.2/);
    assert.match(mismatches.join("\n"), /plugin\.json.*1\.2\.2/);
    assert.match(mismatches.join("\n"), /package-lock\.json.*1\.2\.1/);
    assert.match(mismatches.join("\n"), /v1\.3\.0/);
  });
});
