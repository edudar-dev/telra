import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readHeadCommit, readTagAtHead } from "./git-head.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STARTUP_ISO = new Date().toISOString();
const SHORT_SHA_LENGTH = 7;
const UNRELEASED_SUFFIX = "-dev";
const GIT_DEADLINE_MS = 2_000;

export interface BuildInfo {
  /** The `package.json` version, suffixed `-dev` unless the commit is tagged `v<version>`. */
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

function runGit(args: string[], cwd: string, timeout?: number): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout,
    }).trim();
  } catch {
    return "";
  }
}

// Git also searches parent directories, which would report an unrelated repository's commit.
function canonicalPath(p: string): string {
  const real = fs.realpathSync.native(p);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function isRepositoryRoot(dir: string): boolean {
  const top = runGit(["rev-parse", "--show-toplevel"], dir, GIT_DEADLINE_MS);
  return top !== "" && canonicalPath(top) === canonicalPath(dir);
}

// Waits for git however long it takes: a late answer must not turn a release into `-dev`.
// `--git-dir` keeps git from answering for a repository that only contains `dir`.
function askGitForTag(dir: string, tag: string): boolean {
  const gitDir = path.join(dir, ".git");
  return runGit(["--git-dir", gitDir, "tag", "--points-at", "HEAD"], dir).split("\n").includes(tag);
}

// `git archive` fills this file in (see .gitattributes); a checkout keeps the placeholders.
function readBuildStamp(
  dir: string,
): { buildId: string; buildDate: string; describe: string } | null {
  const file = path.join(dir, "src", "build-stamp.json");
  if (!fs.existsSync(file)) return null;
  const { commit, date, describe } = JSON.parse(fs.readFileSync(file, "utf8")) as {
    commit: string;
    date: string;
    describe: string;
  };
  if (!/^[0-9a-f]{40,}$/.test(commit)) return null;
  return { buildId: commit.slice(0, SHORT_SHA_LENGTH), buildDate: date, describe };
}

export function resolveBuildInfo(
  options: { version?: string; cwd?: string; env?: NodeJS.ProcessEnv; fallbackDate?: string } = {},
): BuildInfo {
  const packageVersion =
    options.version ?? readPackageVersion(new URL("../package.json", import.meta.url));
  const cwd = options.cwd ?? REPO_ROOT;
  const env = options.env ?? process.env;
  const fallbackDate = options.fallbackDate ?? STARTUP_ISO;

  const stamp = readBuildStamp(cwd);
  const git = isRepositoryRoot(cwd)
    ? (args: string[]) => runGit(args, cwd, GIT_DEADLINE_MS)
    : () => "";

  const tag = `v${packageVersion}`;
  // A tag that cannot be seen (not fetched, no git, no stamp) counts as not released.
  const released = stamp
    ? stamp.describe === tag
    : (readTagAtHead(cwd, tag) ?? askGitForTag(cwd, tag));
  const version = released ? packageVersion : `${packageVersion}${UNRELEASED_SUFFIX}`;

  const envBuildId = env.TELRA_BUILD_ID?.trim();
  const buildId =
    envBuildId ||
    stamp?.buildId ||
    readHeadCommit(cwd)?.slice(0, SHORT_SHA_LENGTH) ||
    git(["rev-parse", `--short=${SHORT_SHA_LENGTH}`, "HEAD"]) ||
    "dev";

  const envBuildDate = env.TELRA_BUILD_DATE?.trim();
  const buildDate =
    envBuildDate || stamp?.buildDate || git(["log", "-1", "--format=%cI"]) || fallbackDate;

  return { version, buildId, buildDate };
}

let cachedBuildInfo: BuildInfo | null = null;

export function getBuildInfo(): BuildInfo {
  if (!cachedBuildInfo) {
    cachedBuildInfo = resolveBuildInfo();
  }
  return cachedBuildInfo;
}

/** The version the running product reports, resolved once at startup. */
export const VERSION: string = getBuildInfo().version;

/** The folder this copy of the plugin runs from, with links resolved. */
export const INSTALL_ROOT: string = canonicalPath(REPO_ROOT);
