// Reads a checkout's commit from its files. A `git` process can outlast its deadline on a
// loaded machine, and a build that cannot name itself is mistaken for another one.

import fs from "node:fs";
import path from "node:path";

const COMMIT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

// A file that cannot be read leaves the answer to git, so the reason does not matter here.
function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
}

// In a linked worktree or a submodule, `.git` is a file that points at the real directory.
function findGitDir(root: string): string {
  const entry = path.join(root, ".git");
  const target = readText(entry)?.match(/^gitdir: (.+)$/)?.[1];
  return target ? path.resolve(root, target) : entry;
}

function lookUpRef(gitDir: string, ref: string): string | null {
  // A linked worktree keeps its HEAD to itself and shares the branches.
  const shared = readText(path.join(gitDir, "commondir"));
  const refsDir = shared ? path.resolve(gitDir, shared) : gitDir;
  const loose = readText(path.join(refsDir, ref));
  if (loose !== null) return loose;
  const packed = readText(path.join(refsDir, "packed-refs"))?.split("\n") ?? [];
  const line = packed.find((entry) => entry.trimEnd().endsWith(` ${ref}`));
  return line?.split(" ")[0] ?? null;
}

/**
 * The full id of HEAD in the checkout whose root is `root`, or null when its files do not
 * say: no checkout there, no commit yet, or refs stored in a form only git reads.
 */
export function readHeadCommit(root: string): string | null {
  const gitDir = findGitDir(root);
  const head = readText(path.join(gitDir, "HEAD"));
  if (head === null) return null;
  const ref = head.match(/^ref: (.+)$/)?.[1];
  const commit = ref ? lookUpRef(gitDir, ref) : head;
  return commit !== null && COMMIT_ID.test(commit) ? commit : null;
}
