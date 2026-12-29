import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildRelease, type Release } from "../scripts/build-release.ts";
import { smokeRelease } from "../scripts/smoke-release.ts";
import { resolveBuildInfo } from "../src/version.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The build packages HEAD, so expectations come from HEAD, not an edited working tree.
const { version: VERSION } = JSON.parse(
  execFileSync("git", ["show", "HEAD:package.json"], { cwd: ROOT, encoding: "utf8" }),
) as { version: string };

describe("release build", () => {
  let outDir: string;
  let release: Release;

  before(() => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-release-"));
    release = buildRelease(ROOT, outDir);
  });

  after(() => {
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("archives the plugin without development files", () => {
    assert.equal(path.basename(release.archive), `telra-${VERSION}.zip`);
    const entries = execFileSync("unzip", ["-Z1", release.archive], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
    const topLevel = [...new Set(entries.map((entry) => entry.split("/")[0]))].sort();
    assert.deepEqual(topLevel, [
      "LICENSE",
      "README.md",
      "assets",
      "bin",
      "hooks.json",
      "mcp_config.json",
      "package.json",
      "plugin.json",
      "rules",
      "src",
      "ui",
    ]);
  });

  it("labels the archive with the committed version, not an uncommitted bump", () => {
    const clone = path.join(outDir, "clone");
    execFileSync("git", ["clone", "--quiet", ROOT, clone]);
    const manifest = path.join(clone, "package.json");
    const bumped = { ...JSON.parse(fs.readFileSync(manifest, "utf8")), version: "99.0.0" };
    fs.writeFileSync(manifest, JSON.stringify(bumped));

    const built = buildRelease(clone, path.join(outDir, "bumped"));
    assert.equal(path.basename(built.archive), `telra-${VERSION}.zip`);
  });

  it("publishes the archive checksum in SHA256SUMS.txt and the marketplace catalog", () => {
    const sha256 = crypto
      .createHash("sha256")
      .update(fs.readFileSync(release.archive))
      .digest("hex");
    assert.equal(fs.readFileSync(release.checksums, "utf8"), `${sha256}  telra-${VERSION}.zip\n`);

    const catalog = JSON.parse(fs.readFileSync(release.catalog, "utf8"));
    assert.equal(catalog.name, "telra");
    assert.equal(catalog.plugins.length, 1);
    assert.equal(catalog.plugins[0].name, "telra");
    assert.equal(catalog.plugins[0].version, VERSION);
    assert.deepEqual(catalog.plugins[0].source, {
      source: "url",
      url: `https://github.com/edudar-dev/telra/releases/download/v${VERSION}/telra-${VERSION}.zip`,
      sha256,
    });
  });

  it("reports the released commit and its date once unpacked", () => {
    const pluginDir = path.join(outDir, "unpacked");
    execFileSync("unzip", ["-q", release.archive, "-d", pluginDir]);
    const [commit, date] = execFileSync("git", ["log", "-1", "--format=%H %cI"], {
      cwd: ROOT,
      encoding: "utf8",
    })
      .trim()
      .split(" ") as [string, string];

    const info = resolveBuildInfo({ cwd: pluginDir, env: {}, fallbackDate: "fallback" });
    assert.equal(info.buildId, commit.slice(0, 7));
    assert.equal(info.buildDate, date);
    assert.equal(info.version, resolveBuildInfo({ version: VERSION, cwd: ROOT, env: {} }).version);
  });

  it("runs once unpacked outside the repository", () => {
    smokeRelease(release.archive, resolveBuildInfo({ version: VERSION, env: {} }).version);
  });

  it("fails the smoke test when the archive reports another version", () => {
    assert.throws(() => smokeRelease(release.archive, "0.0.0"), /version/);
  });
});
