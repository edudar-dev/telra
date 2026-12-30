import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { ensurePrivateDir, readRuntimeInfo, writeRuntimeInfo } from "../../src/daemon/runtime.ts";
import type { RuntimeInfo } from "../../src/types.ts";

const info = { transport: "tcp", token: "t", port: 1, pid: 1 } as RuntimeInfo;
const skip = process.getuid === undefined;

describe("runtime directory ownership", { skip }, () => {
  let root: string;
  let dir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "telra-owner-"));
    dir = path.join(root, "run");
    writeRuntimeInfo(info, dir);
  });

  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Another user's directory cannot be made without root, so pose as another user instead.
  const becomeAnotherUser = () => {
    const uid = process.getuid?.() ?? 0;
    mock.method(process as { getuid: () => number }, "getuid", () => uid + 1);
  };

  it("uses a directory the current user owns, including through their own link", () => {
    const link = path.join(root, "link");
    fs.symlinkSync(dir, link);
    for (const candidate of [dir, link]) {
      ensurePrivateDir(candidate);
      assert.equal(readRuntimeInfo(candidate)?.token, info.token);
    }
  });

  it("refuses to read or write a directory another user owns", () => {
    becomeAnotherUser();
    assert.throws(() => readRuntimeInfo(dir), /owned by another user/);
    assert.throws(() => ensurePrivateDir(dir), /owned by another user/);
    assert.throws(() => writeRuntimeInfo(info, dir), /owned by another user/);
  });

  it("refuses a current-user symlink pointing to a directory another user owns", () => {
    const uid = process.getuid?.() ?? 0;
    const link = path.join(root, "link-to-other");
    fs.symlinkSync(dir, link);
    const realStatSync = fs.statSync;
    mock.method(fs, "statSync", ((target: fs.PathLike, opts?: fs.StatSyncOptions) => {
      const stat = realStatSync(target, opts);
      if (stat && target === link) {
        return { ...stat, uid: uid + 1 };
      }
      return stat;
    }) as typeof fs.statSync);
    assert.throws(() => readRuntimeInfo(link), /owned by another user/);
    assert.throws(() => ensurePrivateDir(link), /owned by another user/);
    assert.throws(() => writeRuntimeInfo(info, link), /owned by another user/);
  });

  it("refuses a symlink another user owns even with a trailing slash", () => {
    const uid = process.getuid?.() ?? 0;
    const link = path.join(root, "other-link");
    fs.symlinkSync(dir, link);
    const realLstatSync = fs.lstatSync;
    mock.method(fs, "lstatSync", ((target: fs.PathLike, opts?: fs.StatSyncOptions) => {
      const stat = realLstatSync(target, opts);
      if (stat?.isSymbolicLink()) {
        return { ...stat, uid: uid + 1 };
      }
      return stat;
    }) as typeof fs.lstatSync);
    for (const candidate of [link, `${link}/`]) {
      assert.throws(() => readRuntimeInfo(candidate), /owned by another user/);
      assert.throws(() => ensurePrivateDir(candidate), /owned by another user/);
      assert.throws(() => writeRuntimeInfo(info, candidate), /owned by another user/);
    }
  });

  it("treats a directory that does not exist as having no daemon", () => {
    becomeAnotherUser();
    assert.equal(readRuntimeInfo(path.join(root, "absent")), null);
  });

  it("treats a dangling symlink owned by the current user as having no daemon", () => {
    const dangling = path.join(root, "dangling");
    fs.symlinkSync(path.join(root, "missing"), dangling);
    assert.equal(readRuntimeInfo(dangling), null);
  });
});

describe("Windows runtime directory privacy", { skip: process.platform !== "win32" }, () => {
  it("restricts runtime directory ACLs to the current user, SYSTEM, and Administrators", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "telra-acl-"));
    const dir = path.join(root, "run");
    try {
      writeRuntimeInfo(info, dir);
      const acl = execFileSync("icacls", [dir], { encoding: "utf8" });
      assert.doesNotMatch(acl, /\(I\)/);
      assert.doesNotMatch(acl, /Everyone:/i);
      assert.doesNotMatch(acl, /BUILTIN\\Users:/i);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
