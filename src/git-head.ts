// Reads a checkout's commit and tags from its files. A `git` process can outlast its deadline
// on a loaded machine, and a build that cannot name itself is mistaken for another one.

import fs from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";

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

// A linked worktree keeps its HEAD to itself and shares the branches, tags and objects.
function findCommonDir(gitDir: string): string {
  const shared = readText(path.join(gitDir, "commondir"));
  return shared ? path.resolve(gitDir, shared) : gitDir;
}

function readPackedRefs(commonDir: string): string[] {
  return readText(path.join(commonDir, "packed-refs"))?.split(/\r?\n/) ?? [];
}

function findPackedRef(lines: string[], ref: string): number {
  return lines.findIndex((entry) => entry.endsWith(` ${ref}`));
}

function lookUpRef(gitDir: string, ref: string): string | null {
  const commonDir = findCommonDir(gitDir);
  const loose = readText(path.join(commonDir, ref));
  if (loose !== null) return loose;
  const lines = readPackedRefs(commonDir);
  return lines[findPackedRef(lines, ref)]?.split(" ")[0] ?? null;
}

// Null when the object is packed: finding it there is left to git.
function readLooseObject(commonDir: string, id: string): string | null {
  try {
    const file = path.join(commonDir, "objects", id.slice(0, 2), id.slice(2));
    return inflateSync(fs.readFileSync(file)).toString("utf8");
  } catch {
    return null;
  }
}

// A lightweight tag holds the commit's id; an annotated one holds the id of a tag object.
function looseTagNames(commonDir: string, id: string, commit: string): boolean | null {
  if (id === commit) return true;
  const object = readLooseObject(commonDir, id);
  if (object === null) return null;
  if (object.startsWith("commit ")) return false;
  const target = object.match(/\0object ([0-9a-f]+)\ntype commit\n/)?.[1];
  return target === undefined ? null : target === commit;
}

// `^<id>` under a packed tag is the commit an annotated one points at. Without `fully-peeled`
// in the header, its absence proves nothing.
function packedTagNames(lines: string[], ref: string, commit: string): boolean | null {
  const at = findPackedRef(lines, ref);
  if (at === -1) return false;
  if (lines[at]?.startsWith(`${commit} `) || lines[at + 1] === `^${commit}`) return true;
  return lines[0]?.includes(" fully-peeled ") ? false : null;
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

/**
 * Whether the tag `name` is on HEAD in the checkout whose root is `root`, or null when its
 * files do not say and git has to be asked.
 */
export function readTagAtHead(root: string, name: string): boolean | null {
  if (!fs.existsSync(path.join(root, ".git"))) return false;
  const commit = readHeadCommit(root);
  if (commit === null) return null;
  const commonDir = findCommonDir(findGitDir(root));
  const ref = `refs/tags/${name}`;
  const loose = readText(path.join(commonDir, ref));
  return loose === null
    ? packedTagNames(readPackedRefs(commonDir), ref, commit)
    : looseTagNames(commonDir, loose, commit);
}
