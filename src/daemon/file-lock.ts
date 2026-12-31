import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";

const STALE_CORRUPT_LOCK_MS = 2_000;
const IDENTITY_LENGTH = 16;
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

interface LockFileExamination {
  state: LockFileState;
  /** Tells this stale lock apart from any other that has been at the same path. */
  identity?: string;
}

function examineLockFile(lockPath: string, now = Date.now()): LockFileExamination {
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "r");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return { state: "missing" };
    return { state: "live" };
  }
  try {
    const stat = fs.fstatSync(fd);
    const raw = fs.readFileSync(fd, "utf8");
    const info = parseLockFileContents(raw);
    // Empty or unparseable lock file: give a fresh creator time to finish writing.
    const stale = info
      ? !isProcessAlive(info.pid) || predatesBoot(info, now)
      : now - stat.mtimeMs >= STALE_CORRUPT_LOCK_MS;
    if (!stale) return { state: "live" };
    // The time tells apart empty files, which have the same contents.
    const identity = crypto.createHash("sha256").update(`${stat.mtimeMs}|${raw}`);
    return { state: "stale", identity: identity.digest("hex").slice(0, IDENTITY_LENGTH) };
  } catch {
    return { state: "live" };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error.
    }
  }
}

export function inspectLockFile(lockPath: string, now = Date.now()): LockFileState {
  return examineLockFile(lockPath, now).state;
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

interface ReclaimGuard {
  handle: FileLockHandle;
  /** Guards for the same stale lock whose holders died. */
  abandoned: string[];
}

/**
 * The right to remove one particular stale lock. A guard is named after that lock, so it
 * cannot be used against a later one. A guard whose holder died is passed over, not
 * removed: removing it could take away one that another starter had just made there.
 */
function tryAcquireReclaimGuard(lockPath: string, identity: string): ReclaimGuard | null {
  const abandoned: string[] = [];
  while (true) {
    const guardPath = `${lockPath}.reclaim-${identity}-${abandoned.length}`;
    const handle = tryOpenLock(guardPath);
    if (handle) return { handle, abandoned };
    if (inspectLockFile(guardPath) !== "stale") return null;
    abandoned.push(guardPath);
  }
}

export function tryAcquireFileLock(lockPath: string): FileLockHandle | null {
  const direct = tryOpenLock(lockPath);
  if (direct) return direct;

  const found = examineLockFile(lockPath);
  if (found.state === "missing") {
    return tryOpenLock(lockPath);
  }
  if (!found.identity) {
    return null;
  }

  const guard = tryAcquireReclaimGuard(lockPath, found.identity);
  if (!guard) {
    return null;
  }

  try {
    const recheck = examineLockFile(lockPath);
    if (recheck.state === "missing") {
      return tryOpenLock(lockPath);
    }
    // Someone else reclaimed it first; what is there now needs a guard of its own.
    if (recheck.identity !== found.identity) {
      return null;
    }
    try {
      fs.unlinkSync(lockPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") throw err;
    }
    // The stale lock is gone for good, so nothing relies on its dead reclaimers' guards.
    for (const guardPath of guard.abandoned) {
      try {
        fs.unlinkSync(guardPath);
      } catch {
        // A leftover guard blocks no later lock.
      }
    }
    return tryOpenLock(lockPath);
  } finally {
    guard.handle.release();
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
