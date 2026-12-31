import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RuntimeInfo } from "../types.ts";
import { assertWindowsDirOwner, makeWindowsDirsPrivate } from "./windows-private-dir.ts";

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

export function getRuntimeDir(env: NodeJS.ProcessEnv = process.env): string {
  const envDir = env.TELRA_RUNTIME_DIR?.trim();
  if (envDir) return envDir;
  if (typeof process.getuid === "function") {
    return path.join(os.tmpdir(), `telra-${process.getuid()}`);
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
  return path.join(os.tmpdir(), `telra-${user || "0"}`);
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
 */
function assertOwnedByCurrentUser(dir: string, windowsTimeoutMs?: number): void {
  const targetPath = dir.replace(/[\\/]+$/, "") || dir;
  const entry = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!entry) return;
  const uid = process.getuid?.();
  if (uid === undefined) {
    assertWindowsDirOwner(targetPath, windowsTimeoutMs);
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

/** `ownerCheckTimeoutMs` bounds the check that only Windows needs a process for. */
export function readRuntimeInfo(
  runtimeDir = getRuntimeDir(),
  ownerCheckTimeoutMs?: number,
): RuntimeInfo | null {
  assertOwnedByCurrentUser(runtimeDir, ownerCheckTimeoutMs);
  const filePath = getRuntimeFilePath(runtimeDir);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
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
      const existing = readRuntimeInfo(runtimeDir);
      if (!existing || existing.token !== expectedToken) return;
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
