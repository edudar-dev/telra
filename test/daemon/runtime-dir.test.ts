import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  ensurePrivateDir,
  readRuntimeInfo,
  removeRuntimeInfo,
  writeRuntimeInfo,
} from "../../src/daemon/runtime.ts";
import { makeWindowsDirsPrivate } from "../../src/daemon/windows-private-dir.ts";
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

  it("never writes the token into a file left at its temporary path", () => {
    const planted = path.join(root, "planted");
    fs.writeFileSync(planted, "");
    fs.symlinkSync(planted, path.join(dir, `runtime.json.${process.pid}.tmp`));
    writeRuntimeInfo(info, dir);
    assert.equal(fs.readFileSync(planted, "utf8"), "");
    assert.equal(fs.lstatSync(path.join(dir, "runtime.json")).isSymbolicLink(), false);
  });

  // The directory stays ours, as one does that others could write to until Telra secured it.
  it("refuses a runtime.json another user owns", () => {
    const uid = process.getuid?.() ?? 0;
    const realFstatSync = fs.fstatSync;
    mock.method(fs, "fstatSync", ((fd: number, opts?: fs.StatSyncOptions) => {
      const stat = realFstatSync(fd, opts);
      return Object.assign(stat, { uid: uid + 1 });
    }) as typeof fs.fstatSync);
    assert.throws(() => readRuntimeInfo(dir), /runtime\.json: it is owned by another user/);
  });

  it("refuses a runtime.json that is a link, even to a file the current user owns", () => {
    const file = path.join(dir, "runtime.json");
    const elsewhere = path.join(root, "elsewhere.json");
    fs.renameSync(file, elsewhere);
    fs.symlinkSync(elsewhere, file);
    assert.throws(() => readRuntimeInfo(dir), /runtime\.json: it is not a regular file/);
  });

  it("refuses a runtime.json that is a pipe without waiting for a writer", () => {
    const file = path.join(dir, "runtime.json");
    fs.rmSync(file);
    execFileSync("mkfifo", [file]);
    assert.throws(() => readRuntimeInfo(dir), /runtime\.json: it is not a regular file/);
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

describe("a Windows access check that cannot run", () => {
  const systemRoot = process.env.SystemRoot;
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "telra-nops-"));
    process.env.SystemRoot = path.join(root, "no-windows");
  });

  afterEach(() => {
    if (systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = systemRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses the directory", () => {
    assert.throws(() => makeWindowsDirsPrivate([root]), /cannot verify who has access/);
  });
});

// Poses as Windows with the runtime directory outside the user profile, where owners are
// checked by PowerShell.
describe("Windows runtime.json owner check", () => {
  const getuid = Object.getOwnPropertyDescriptor(process, "getuid");
  let root: string;
  let dir: string;
  let file: string;
  let powershell: () => string;
  let checked: string[];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "telra-shared-"));
    dir = path.join(root, "run");
    file = path.join(dir, "runtime.json");
    checked = [];
    powershell = () => "trusted";
    Object.defineProperty(process, "getuid", { value: undefined, configurable: true });
    mock.method(os, "homedir", () => fs.mkdtempSync(path.join(root, "home-")));
    mock.method(childProcess, "execFileSync", ((
      _command: string,
      _args: string[],
      options: { env: NodeJS.ProcessEnv },
    ) => {
      checked.push(options.env.TELRA_CHECKED_PATHS ?? "");
      return powershell();
    }) as unknown as typeof childProcess.execFileSync);
    syncBuiltinESMExports();
    writeRuntimeInfo(info, dir);
    checked = [];
  });

  afterEach(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
    if (getuid) Object.defineProperty(process, "getuid", getuid);
    else delete (process as { getuid?: unknown }).getuid;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("removes the daemon's own runtime.json without starting PowerShell", () => {
    removeRuntimeInfo(dir, info.token);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(checked, []);
  });

  const failingAfter = (change: () => void) => () => {
    change();
    throw new Error("no such file");
  };

  it("finds no daemon when runtime.json is removed while its owner is checked", () => {
    powershell = failingAfter(() => fs.rmSync(file, { force: true }));
    assert.equal(readRuntimeInfo(dir), null);
  });

  it("checks the new runtime.json when it is replaced during the check", () => {
    powershell = () => {
      powershell = () => "trusted";
      writeRuntimeInfo({ ...info, token: "next" }, dir);
      throw new Error("no such file");
    };
    assert.equal(readRuntimeInfo(dir)?.token, "next");
  });

  it("refuses a runtime.json whose owner cannot be checked", () => {
    powershell = failingAfter(() => {});
    assert.throws(() => readRuntimeInfo(dir), /cannot verify who has access/);
  });

  // A directory Telra has not written in, so that reading it starts a check.
  const makeUncheckedDir = () => fs.mkdtempSync(path.join(root, "unchecked-"));

  it("checks a runtime.json planted while the directory is checked", () => {
    const unchecked = makeUncheckedDir();
    const planted = path.join(unchecked, "runtime.json");
    powershell = () => {
      fs.writeFileSync(planted, JSON.stringify(info));
      powershell = () => `foreign-owner${planted}`;
      return "trusted";
    };
    assert.throws(() => readRuntimeInfo(unchecked), /owned by another user/);
  });

  const replaceFile = () => {
    fs.writeFileSync(`${file}.next`, JSON.stringify(info));
    fs.renameSync(`${file}.next`, file);
  };

  it("gives up on a runtime.json that keeps being replaced", () => {
    replaceFile();
    powershell = () => {
      replaceFile();
      return "trusted";
    };
    assert.throws(() => readRuntimeInfo(dir), /kept changing/);
  });

  it("does not start another check once the time allowed has passed", () => {
    const timeoutMs = 700;
    let now = 0;
    mock.method(Date, "now", () => now);
    replaceFile();
    powershell = () => {
      now += timeoutMs;
      replaceFile();
      return "trusted";
    };
    assert.throws(
      () => readRuntimeInfo(dir, { ownerCheckTimeoutMs: timeoutMs }),
      /cannot verify who has access/,
    );
    assert.equal(checked.length, 1);
  });
});

describe("Windows runtime directory privacy", { skip: process.platform !== "win32" }, () => {
  const EVERYONE = "*S-1-1-0";
  const LOCAL_SERVICE = "*S-1-5-19";
  const roots: string[] = [];

  const makeRoot = (parent: string) => {
    const root = fs.mkdtempSync(path.join(parent, "telra-acl-"));
    roots.push(root);
    return root;
  };
  // Outside the user profile, where other users can create directories too.
  const makeSharedRoot = () => makeRoot(process.env.ProgramData ?? "C:\\ProgramData");
  const icacls = (...args: string[]) => execFileSync("icacls", args, { encoding: "utf8" });

  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  const assertPrivate = (dir: string) => {
    const acl = icacls(dir);
    assert.doesNotMatch(acl, /\(I\)/);
    assert.doesNotMatch(acl, /Everyone:/i);
    assert.doesNotMatch(acl, /BUILTIN\\Users:/i);
  };

  it("restricts runtime directory ACLs to the current user, SYSTEM, and Administrators", () => {
    const dir = path.join(makeRoot(os.tmpdir()), "run");
    writeRuntimeInfo(info, dir);
    assertPrivate(dir);
  });

  it("removes explicit access someone granted on an existing directory", () => {
    const dir = path.join(makeSharedRoot(), "run");
    fs.mkdirSync(dir);
    icacls(dir, "/grant", `${EVERYONE}:(OI)(CI)F`);
    writeRuntimeInfo(info, dir);
    assertPrivate(dir);
    assert.equal(readRuntimeInfo(dir)?.token, info.token);
  });

  it("refuses to read or write a directory another user owns", (t) => {
    // Not written through Telra, which would remember having checked it.
    const dir = path.join(makeSharedRoot(), "run");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "runtime.json"), JSON.stringify(info));
    try {
      icacls(dir, "/setowner", LOCAL_SERVICE);
    } catch {
      t.skip("changing a directory's owner needs an elevated process");
      return;
    }
    assert.throws(() => readRuntimeInfo(dir), /owned by another user/);
    assert.throws(() => writeRuntimeInfo(info, dir), /owned by another user/);
  });

  it("refuses a runtime.json another user owns in a directory the current user owns", (t) => {
    const dir = path.join(makeSharedRoot(), "run");
    fs.mkdirSync(dir);
    const file = path.join(dir, "runtime.json");
    fs.writeFileSync(file, JSON.stringify(info));
    try {
      icacls(file, "/setowner", LOCAL_SERVICE);
    } catch {
      t.skip("changing a file's owner needs an elevated process");
      return;
    }
    assert.throws(() => readRuntimeInfo(dir), /runtime\.json: it is owned by another user/);
  });

  it("refuses a link outside the user profile", () => {
    const root = makeSharedRoot();
    const dir = path.join(root, "run");
    const link = path.join(root, "link");
    writeRuntimeInfo(info, dir);
    fs.symlinkSync(dir, link, "junction");
    assert.throws(() => readRuntimeInfo(link), /link outside your user profile/);
    assert.throws(() => writeRuntimeInfo(info, link), /link outside your user profile/);
  });
});
