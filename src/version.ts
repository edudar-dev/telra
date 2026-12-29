import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STARTUP_ISO = new Date().toISOString();

/** The plugin version. `package.json` is the single source; releases check the rest against it. */
export const VERSION: string = readPackageVersion(new URL("../package.json", import.meta.url));

export interface BuildInfo {
  version: string;
  buildId: string;
  buildDate: string;
}

function readPackageVersion(manifest: URL): string {
  const { version } = JSON.parse(fs.readFileSync(manifest, "utf8")) as { version?: unknown };
  if (typeof version !== "string" || version === "") {
    throw new Error(`No "version" in ${manifest.pathname}`);
  }
  return version;
}

function runGit(args: string[], cwd: string): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    }).trim();
  } catch {
    return "";
  }
}

// Git also searches parent directories, which would report an unrelated repository's commit.
function isRepositoryRoot(dir: string): boolean {
  const top = runGit(["rev-parse", "--show-toplevel"], dir);
  return top !== "" && fs.realpathSync(top) === fs.realpathSync(dir);
}

export function resolveBuildInfo(
  options: { version?: string; cwd?: string; env?: NodeJS.ProcessEnv; fallbackDate?: string } = {},
): BuildInfo {
  const version = options.version ?? VERSION;
  const cwd = options.cwd ?? REPO_ROOT;
  const env = options.env ?? process.env;
  const fallbackDate = options.fallbackDate ?? STARTUP_ISO;

  const git = isRepositoryRoot(cwd) ? (args: string[]) => runGit(args, cwd) : () => "";

  const envBuildId = env.TELRA_BUILD_ID?.trim();
  const buildId = envBuildId || git(["rev-parse", "--short=7", "HEAD"]) || "dev";

  const envBuildDate = env.TELRA_BUILD_DATE?.trim();
  const buildDate = envBuildDate || git(["log", "-1", "--format=%cI"]) || fallbackDate;

  return { version, buildId, buildDate };
}

let cachedBuildInfo: BuildInfo | null = null;

export function getBuildInfo(): BuildInfo {
  if (!cachedBuildInfo) {
    cachedBuildInfo = resolveBuildInfo();
  }
  return cachedBuildInfo;
}
