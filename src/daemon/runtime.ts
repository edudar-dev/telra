import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RuntimeInfo } from "../types.ts";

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
function assertOwnedByCurrentUser(dir: string): void {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const targetPath = dir.replace(/[\\/]+$/, "") || dir;
  const entry = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!entry) return;
  const target = fs.statSync(targetPath, { throwIfNoEntry: false });
  if (entry.uid !== uid || (target && target.uid !== uid)) {
    throw new Error(`Refusing to use ${dir}: it is owned by another user`);
  }
}

function windowsSystemBinary(name: string): string {
  return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);
}

function restrictWindowsDirAcl(dir: string): void {
  let principal = "";
  try {
    const out = execFileSync(windowsSystemBinary("whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: 3_000,
    }).trim();
    const match = out.match(/"(S-\d-[\d-]+)"/);
    if (match?.[1]) principal = `*${match[1]}`;
  } catch {
    // Fall back to username below.
  }
  if (!principal) {
    try {
      principal = os.userInfo().username;
    } catch {
      return;
    }
  }
  if (!principal) return;
  try {
    execFileSync(
      windowsSystemBinary("icacls.exe"),
      [
        dir,
        "/inheritance:r",
        "/grant:r",
        `${principal}:(OI)(CI)F`,
        "*S-1-5-18:(OI)(CI)F",
        "*S-1-5-32-544:(OI)(CI)F",
      ],
      {
        stdio: "ignore",
        windowsHide: true,
        timeout: 3_000,
      },
    );
  } catch {
    // Best-effort on filesystems or environments without icacls support.
  }
}

export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertOwnedByCurrentUser(dir);
  if (process.platform === "win32") {
    restrictWindowsDirAcl(dir);
    return;
  }
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best-effort on platforms that ignore chmod.
  }
}

export function readRuntimeInfo(runtimeDir = getRuntimeDir()): RuntimeInfo | null {
  assertOwnedByCurrentUser(runtimeDir);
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
  fs.writeFileSync(tmpPath, JSON.stringify(info, null, 2), { mode: 0o600 });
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
