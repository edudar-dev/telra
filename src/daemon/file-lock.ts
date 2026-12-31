import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";

const STALE_CORRUPT_LOCK_MS = 2_000;
/** Allows for the wall clock having been moved since the machine booted. */
const BOOT_TIME_TOLERANCE_MS = 60_000;

export interface FileLockInfo {
  pid: number;
  token: string;
  createdAt: string;
}

export interface FileLockHandle {
  lockPath: string;
  token: string;
  release: () => void;
}

export type LockFileState = "missing" | "live" | "stale";

function parseLockFileContents(raw: string): FileLockInfo | null {
  try {
    const parsed = JSON.parse(raw) as Partial<FileLockInfo>;
    if (
      typeof parsed?.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0 &&
      typeof parsed.createdAt === "string"
    ) {
      return parsed as FileLockInfo;
    }
    return null;
  } catch {
    return null;
  }
}

export function readLockFile(lockPath: string): FileLockInfo | null {
  try {
    return parseLockFileContents(fs.readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
}

/** A reboot ends every holder, though its pid may since belong to another process. */
function predatesBoot(info: FileLockInfo, now: number): boolean {
  return Date.parse(info.createdAt) < now - os.uptime() * 1000 - BOOT_TIME_TOLERANCE_MS;
}

export function inspectLockFile(lockPath: string, now = Date.now()): LockFileState {
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "r");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return "missing";
    return "live";
  }
  try {
    const stat = fs.fstatSync(fd);
    const raw = fs.readFileSync(fd, "utf8");
    const info = parseLockFileContents(raw);
    if (info) {
      return isProcessAlive(info.pid) && !predatesBoot(info, now) ? "live" : "stale";
    }
    // Empty or unparseable lock file: give a fresh creator time to finish writing.
    return now - stat.mtimeMs >= STALE_CORRUPT_LOCK_MS ? "stale" : "live";
  } catch {
    return "live";
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error.
    }
  }
}

export function isLockFileStale(lockPath: string, now = Date.now()): boolean {
  return inspectLockFile(lockPath, now) === "stale";
}

export function isLiveLockHeld(lockPath: string): boolean {
  return inspectLockFile(lockPath) === "live";
}

function releaseLockIfOwned(lockPath: string, token: string): void {
  const current = readLockFile(lockPath);
  if (!current || current.token !== token) return;
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Ignore missing file.
  }
}

function tryOpenLock(lockPath: string): FileLockHandle | null {
  const token = crypto.randomBytes(16).toString("hex");
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    createdAt: new Date().toISOString(),
  } satisfies FileLockInfo);
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EEXIST") return null;
    throw err;
  }
  try {
    fs.writeFileSync(fd, payload, "utf8");
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error.
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Ignore unlink error.
    }
    throw err;
  }
  try {
    fs.closeSync(fd);
  } catch {
    // Ignore close error.
  }

  let released = false;
  return {
    lockPath,
    token,
    release: () => {
      if (released) return;
      released = true;
      releaseLockIfOwned(lockPath, token);
    },
  };
}

function tryAcquireReclaimGuard(reclaimPath: string): FileLockHandle | null {
  const direct = tryOpenLock(reclaimPath);
  if (direct) return direct;
  const state = inspectLockFile(reclaimPath);
  if (state === "missing") {
    return tryOpenLock(reclaimPath);
  }
  if (state === "stale") {
    try {
      fs.unlinkSync(reclaimPath);
    } catch {
      // Another reclaimer may have already removed it.
    }
    return tryOpenLock(reclaimPath);
  }
  return null;
}

export function tryAcquireFileLock(lockPath: string): FileLockHandle | null {
  const direct = tryOpenLock(lockPath);
  if (direct) return direct;

  const state = inspectLockFile(lockPath);
  if (state === "missing") {
    return tryOpenLock(lockPath);
  }
  if (state === "live") {
    return null;
  }

  const reclaimPath = `${lockPath}.reclaim`;
  const reclaim = tryAcquireReclaimGuard(reclaimPath);
  if (!reclaim) {
    return null;
  }

  try {
    const recheck = inspectLockFile(lockPath);
    if (recheck === "missing") {
      return tryOpenLock(lockPath);
    }
    if (recheck === "live") {
      return null;
    }
    try {
      fs.unlinkSync(lockPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") throw err;
    }
    return tryOpenLock(lockPath);
  } finally {
    reclaim.release();
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code !== "ESRCH";
  }
}
