import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RuntimeInfo } from "../types.ts";
import { isProcessAlive } from "./file-lock.ts";
import { type Host, hostSuffix, parseHost } from "./host.ts";
import { assertWindowsOwner, makeWindowsDirsPrivate } from "./windows-private-dir.ts";

export class DaemonAlreadyRunningError extends Error {
  readonly code = "DAEMON_ALREADY_RUNNING";
  readonly runtimeDir: string;
  readonly existingPid?: number;

  constructor(runtimeDir: string, existingPid?: number, detail?: string) {
    const pidText = existingPid !== undefined ? ` (pid=${existingPid})` : "";
    const detailText = detail ? `: ${detail}` : "";
    super(`Telra daemon is already running${pidText} for ${runtimeDir}${detailText}`);
    this.name = "DaemonAlreadyRunningError";
    this.runtimeDir = runtimeDir;
    this.existingPid = existingPid;
  }
}

class NotRegularFileError extends Error {
  constructor(filePath: string) {
    super(`Refusing to use ${filePath}: it is not a regular file`);
    this.name = "NotRegularFileError";
  }
}

export function getRuntimeDir(env: NodeJS.ProcessEnv = process.env): string {
  const suffix = hostSuffix(parseHost(env.TELRA_HOST));
  const envDir = env.TELRA_RUNTIME_DIR?.trim();
  if (envDir) return envDir;
  if (typeof process.getuid === "function") {
    return path.join(os.tmpdir(), `telra-${process.getuid()}${suffix}`);
  }
  const user = (() => {
    try {
      return os.userInfo().username;
    } catch {
      return "";
    }
  })()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return path.join(os.tmpdir(), `telra-${user || "0"}${suffix}`);
}

export function getRuntimeFilePath(runtimeDir = getRuntimeDir()): string {
  return path.join(runtimeDir, "runtime.json");
}

export function getSocketPath(runtimeDir = getRuntimeDir()): string {
  return path.join(runtimeDir, "d.sock");
}

export function getDaemonLockPath(runtimeDir = getRuntimeDir()): string {
  return path.join(runtimeDir, "daemon.lock");
}

export function getDaemonStartLockPath(runtimeDir = getRuntimeDir()): string {
  return path.join(runtimeDir, "daemon-start.lock");
}

/**
 * The default runtime directory has a predictable name in a temp folder that other users
 * may share, so one of them could create it first and plant their own daemon address.
 * Checks both the entry and what it links to; a missing directory passes.
 * `windowsFile` is checked here too, so that Windows needs only one process for both.
 */
function assertOwnedByCurrentUser(
  dir: string,
  windowsTimeoutMs?: number,
  windowsFile?: string,
): void {
  const targetPath = dir.replace(/[\\/]+$/, "") || dir;
  const entry = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!entry) return;
  const uid = process.getuid?.();
  if (uid === undefined) {
    assertWindowsOwner(targetPath, windowsTimeoutMs, windowsFile);
    return;
  }
  const target = fs.statSync(targetPath, { throwIfNoEntry: false });
  if (entry.uid !== uid || (target && target.uid !== uid)) {
    throw new Error(`Refusing to use ${dir}: it is owned by another user`);
  }
}

export function ensurePrivateDir(dir: string): void {
  ensurePrivateDirs([dir]);
}

/** Like `ensurePrivateDir`, but Windows secures all of them in one PowerShell run. */
export function ensurePrivateDirs(dirs: string[]): void {
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    makeWindowsDirsPrivate(dirs);
    return;
  }
  for (const dir of dirs) {
    assertOwnedByCurrentUser(dir);
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best-effort on platforms that ignore chmod.
    }
  }
}

/**
 * Returns null if there is no file to read. Owning its directory is not enough: while
 * others could write there, one of them may have left this file, and securing the
 * directory afterwards does not remove it. Windows ownership is checked with the
 * directory's, not here.
 */
function readOwnedFile(filePath: string): string | null {
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  let fd: number;
  try {
    const entry = fs.lstatSync(filePath);
    // Telra never writes a link, and opening a pipe would wait for whoever made it.
    if (!entry.isFile()) throw new NotRegularFileError(filePath);
    // The flags hold if the entry is swapped after that check. Windows has neither.
    fd = fs.openSync(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    if (err instanceof NotRegularFileError) throw err;
    // Missing, or unreadable as while a daemon replaces it: no daemon to be found.
    return null;
  }
  try {
    const uid = process.getuid?.();
    if (uid !== undefined && fs.fstatSync(fd).uid !== uid) {
      throw new Error(`Refusing to use ${filePath}: it is owned by another user`);
    }
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** A runtime override can point to a different host's daemon. Never use its credentials. */
export function readRuntimeInfo(
  runtimeDir = getRuntimeDir(),
  options: { host?: Host; ownerCheckTimeoutMs?: number } = {},
): RuntimeInfo | null {
  const filePath = getRuntimeFilePath(runtimeDir);
  assertOwnedByCurrentUser(runtimeDir, options.ownerCheckTimeoutMs, filePath);
  const raw = readOwnedFile(filePath);
  const info = raw === null ? null : parseRuntimeInfo(raw);
  if (!info) return null;
  const host = options.host ?? parseHost(process.env.TELRA_HOST);
  const actual = parseHost(info.telraHost);
  if (actual === host) return info;
  if (!isProcessAlive(info.pid)) return null;
  throw new Error(
    `Runtime directory ${runtimeDir} belongs to the ${actual} daemon. Choose a separate runtime directory for ${host}.`,
  );
}

function parseRuntimeInfo(raw: string): RuntimeInfo | null {
  try {
    const parsed = JSON.parse(raw) as RuntimeInfo;
    if (!parsed?.token || !parsed.transport) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeRuntimeInfo(info: RuntimeInfo, runtimeDir = getRuntimeDir()): string {
  ensurePrivateDir(runtimeDir);
  const filePath = getRuntimeFilePath(runtimeDir);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  // Someone who could once write here may have left a file or link at this predictable
  // name, which would keep their access to the token.
  fs.rmSync(tmpPath, { force: true });
  fs.writeFileSync(tmpPath, JSON.stringify(info, null, 2), { mode: 0o600, flag: "wx" });
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best-effort.
  }
  return filePath;
}

export function removeRuntimeInfo(runtimeDir = getRuntimeDir(), expectedToken?: string): void {
  const filePath = getRuntimeFilePath(runtimeDir);
  if (expectedToken) {
    try {
      // Not `readRuntimeInfo`: nothing is sent where this file points, and checking its
      // owner would hold up a daemon's shutdown on Windows with a PowerShell run.
      assertOwnedByCurrentUser(runtimeDir);
      const raw = readOwnedFile(filePath);
      if (raw === null || parseRuntimeInfo(raw)?.token !== expectedToken) return;
    } catch {
      return;
    }
  }
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore missing file.
  }
}
