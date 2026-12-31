import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { readHeadCommit } from "../../src/git-head.ts";

describe("reading a checkout's commit from its files", () => {
  let dir: string;
  let repo: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  const commit = (cwd: string) =>
    git(cwd, "commit", "-q", "--no-gpg-sign", "--allow-empty", "-m", "x");
  const head = (cwd: string) => git(cwd, "rev-parse", "HEAD");

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-head-"));
    repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    git(repo, "-c", "init.defaultRefFormat=files", "init", "-q");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });

  it("follows a branch, loose or packed", () => {
    commit(repo);
    assert.equal(readHeadCommit(repo), head(repo));
    git(repo, "pack-refs", "--all");
    assert.equal(readHeadCommit(repo), head(repo));
    commit(repo);
    assert.equal(readHeadCommit(repo), head(repo));
  });

  it("reads a detached HEAD", () => {
    commit(repo);
    git(repo, "checkout", "-q", "--detach");
    commit(repo);
    assert.equal(readHeadCommit(repo), head(repo));
  });

  it("reads a linked worktree rather than the checkout it came from", () => {
    commit(repo);
    const linked = path.join(dir, "linked");
    git(repo, "worktree", "add", "-q", "-b", "other", linked);
    commit(linked);
    assert.equal(readHeadCommit(linked), head(linked));
    git(repo, "pack-refs", "--all");
    assert.equal(readHeadCommit(linked), head(linked));
  });

  it("answers null where there is no commit to read", () => {
    assert.equal(readHeadCommit(repo), null);
    assert.equal(readHeadCommit(dir), null);
  });
});
