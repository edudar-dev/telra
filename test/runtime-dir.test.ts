import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { ensurePrivateDir, readRuntimeInfo, writeRuntimeInfo } from "../src/runtime.ts";
import type { RuntimeInfo } from "../src/types.ts";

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

  it("treats a directory that does not exist as having no daemon", () => {
    becomeAnotherUser();
    assert.equal(readRuntimeInfo(path.join(root, "absent")), null);
  });
});
