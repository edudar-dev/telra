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
import { VERSION } from "../src/version.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

  it("runs once unpacked outside the repository", () => {
    smokeRelease(release.archive, VERSION);
  });

  it("fails the smoke test when the archive reports another version", () => {
    assert.throws(() => smokeRelease(release.archive, "0.0.0"), /version/);
  });
});
