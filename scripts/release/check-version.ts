import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface Manifest {
  version?: string;
  packages?: Record<string, { version?: string }>;
}

function readManifest(rootDir: string, name: string): Manifest {
  return JSON.parse(fs.readFileSync(path.join(rootDir, name), "utf8")) as Manifest;
}

/**
 * Every way the release version disagrees with `package.json` under `rootDir`:
 * Both plugin manifests, `package-lock.json` and, when releasing, the `v<version>` git tag.
 */
export function findVersionMismatches(rootDir: string, tag?: string): string[] {
  const expected = readManifest(rootDir, "package.json").version;
  const lock = readManifest(rootDir, "package-lock.json");
  const found: [string, string | undefined][] = [
    ["plugin.json", readManifest(rootDir, "plugin.json").version],
    [".codex-plugin/plugin.json", readManifest(rootDir, ".codex-plugin/plugin.json").version],
    ["package-lock.json", lock.version],
    ["package-lock.json (root package)", lock.packages?.[""]?.version],
  ];
  const mismatches = found
    .filter(([, version]) => version !== expected)
    .map(([file, version]) => `${file} has ${version}, package.json has ${expected}`);
  if (tag !== undefined && tag !== `v${expected}`) {
    mismatches.push(`tag ${tag} does not match package.json version ${expected}`);
  }
  return mismatches;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const mismatches = findVersionMismatches(root, process.argv[2]);
  for (const mismatch of mismatches) console.error(mismatch);
  if (mismatches.length > 0) process.exitCode = 1;
}
