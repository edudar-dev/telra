import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RuntimeInfo } from "./types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STALE_CORRUPT_LOCK_MS = 2_000;
const LOCK_POLL_INTERVAL_MS = 80;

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

export function getRuntimeDir(): string {
  const envDir = process.env.TELRA_RUNTIME_DIR?.trim();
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

export type LockFileState = "missing" | "live" | "stale";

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
      return isProcessAlive(info.pid) ? "live" : "stale";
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

export function daemonHttpRequest<T = unknown>(
  info: RuntimeInfo,
  method: "GET" | "POST",
  urlPath: string,
  body?: unknown,
  timeoutMs = 15_000,
): Promise<{ status: number; data: T }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${info.token}`,
    };
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload));
    }

    const reqOptions: http.RequestOptions =
      info.transport === "unix"
        ? {
            socketPath: info.socketPath,
            path: urlPath,
            method,
            headers,
            timeout: timeoutMs,
          }
        : {
            host: info.host ?? "127.0.0.1",
            port: info.port,
            path: urlPath,
            method,
            headers,
            timeout: timeoutMs,
          };

    const req = http.request(reqOptions, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          const data = text ? (JSON.parse(text) as T) : ({} as T);
          resolve({ status: res.statusCode ?? 200, data });
        } catch {
          reject(new Error(`Invalid JSON from daemon (${res.statusCode}): ${text.slice(0, 200)}`));
        }
      });
    });

    req.on("timeout", () => {
      req.destroy(new Error(`Daemon request timed out after ${timeoutMs}ms: ${method} ${urlPath}`));
    });
    req.on("error", reject);

    if (payload !== undefined) req.write(payload);
    req.end();
  });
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

export interface DaemonHealthProbe {
  healthy: boolean;
  errorCode?: string;
  errorMessage?: string;
}

export async function probeDaemonHealth(info: RuntimeInfo): Promise<DaemonHealthProbe> {
  try {
    const res = await daemonHttpRequest<{ ok?: boolean }>(info, "GET", "/health", undefined, 1_500);
    if (res.status === 200 && res.data?.ok === true) {
      return { healthy: true };
    }
    return { healthy: false, errorMessage: `HTTP ${res.status}` };
  } catch (err) {
    const errno = err as NodeJS.ErrnoException | undefined;
    return {
      healthy: false,
      errorCode: typeof errno?.code === "string" ? errno.code : undefined,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function isDaemonHealthy(info: RuntimeInfo): Promise<boolean> {
  return (await probeDaemonHealth(info)).healthy;
}

export async function syncLsConnectionFromEnv(
  info: RuntimeInfo,
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<boolean> {
  const env = options?.env ?? process.env;
  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS?.trim() ?? "";
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim() ?? "";
  if (!lsAddress || !csrfToken) {
    return false;
  }
  try {
    const res = await daemonHttpRequest<{ ok?: boolean }>(
      info,
      "POST",
      "/archive-watcher/config",
      { ls_address: lsAddress, csrf_token: csrfToken },
      options?.timeoutMs ?? 1_000,
    );
    return res.status === 200 && res.data?.ok === true;
  } catch {
    return false;
  }
}

async function checkExistingDaemon(runtimeDir: string): Promise<RuntimeInfo | null> {
  const existing = readRuntimeInfo(runtimeDir);
  if (!existing) return null;
  const probe = await probeDaemonHealth(existing);
  if (probe.healthy) {
    return existing;
  }
  // A daemon removes runtime.json before it stops listening, so the probe can fail
  // because it was shutting down; that one is gone, not unhealthy.
  if (readRuntimeInfo(runtimeDir)?.token !== existing.token) {
    return null;
  }
  if (probe.errorCode === "EPERM" || probe.errorCode === "EACCES") {
    throw new Error(
      `Existing telra daemon (pid=${existing.pid}, runtimeDir=${runtimeDir}) is unreachable (${probe.errorCode}): ${probe.errorMessage}. Refusing to overwrite live daemon state.`,
    );
  }
  if (isProcessAlive(existing.pid)) {
    throw new Error(
      `Existing telra daemon (pid=${existing.pid}, runtimeDir=${runtimeDir}) is still running but failed health check (${probe.errorMessage ?? "unhealthy"}). Refusing to overwrite live daemon state.`,
    );
  }
  return null;
}

export async function ensureDaemonRunning(options?: {
  runtimeDir?: string;
  startupTimeoutMs?: number;
}): Promise<RuntimeInfo> {
  const runtimeDir = options?.runtimeDir ?? getRuntimeDir();
  const immediate = await checkExistingDaemon(runtimeDir);
  if (immediate) return immediate;

  ensurePrivateDir(runtimeDir);
  const startLockPath = getDaemonStartLockPath(runtimeDir);
  const daemonLockPath = getDaemonLockPath(runtimeDir);
  const deadline = Date.now() + (options?.startupTimeoutMs ?? 10_000);

  while (Date.now() < deadline) {
    const startLock = tryAcquireFileLock(startLockPath);
    if (!startLock) {
      const info = await checkExistingDaemon(runtimeDir);
      if (info) return info;
      await new Promise((r) => setTimeout(r, LOCK_POLL_INTERVAL_MS));
      continue;
    }

    try {
      // Re-check after acquiring the start lock in case another caller just finished starting.
      const existing = await checkExistingDaemon(runtimeDir);
      if (existing) return existing;

      // If a daemon process already holds daemon.lock (e.g., started directly or by a crashed
      // spawner), wait for it to finish writing runtime.json instead of spawning another one.
      if (isLiveLockHeld(daemonLockPath)) {
        while (Date.now() < deadline) {
          const info = await checkExistingDaemon(runtimeDir);
          if (info) return info;
          if (!isLiveLockHeld(daemonLockPath)) break;
          await new Promise((r) => setTimeout(r, LOCK_POLL_INTERVAL_MS));
        }
        continue;
      }

      const daemonScript = path.join(__dirname, "daemon.ts");
      const logPath = path.join(runtimeDir, "daemon.log");
      const logFd = fs.openSync(logPath, "a", 0o600);

      let childExitCode: number | null = null;
      let childExitSignal: NodeJS.Signals | null = null;
      let childExited = false;
      let childSpawnError: Error | null = null;

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(process.execPath, [daemonScript], {
          detached: true,
          windowsHide: true,
          stdio: ["ignore", logFd, logFd],
          env: {
            ...process.env,
            TELRA_RUNTIME_DIR: runtimeDir,
          },
        });
      } finally {
        try {
          fs.closeSync(logFd);
        } catch {
          // Ignore close error.
        }
      }
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        childExited = true;
        childExitCode = code;
        childExitSignal = signal;
      };
      const onError = (err: Error) => {
        childExited = true;
        childSpawnError = err;
      };
      child.once("exit", onExit);
      child.once("error", onError);
      child.unref();

      try {
        while (Date.now() < deadline) {
          const info = await checkExistingDaemon(runtimeDir);
          if (info) return info;
          if (childSpawnError) {
            throw childSpawnError;
          }
          if (childExited) {
            // A child may exit with code 0 after losing a race to another daemon that is
            // still starting. Keep waiting while a live daemon lock is held.
            if (isLiveLockHeld(daemonLockPath)) {
              await new Promise((r) => setTimeout(r, LOCK_POLL_INTERVAL_MS));
              continue;
            }
            if (childExitCode !== 0 && childExitCode !== null) {
              throw new Error(
                `Telra daemon exited before becoming ready (code=${childExitCode}, runtimeDir=${runtimeDir})`,
              );
            }
            if (childExitSignal) {
              throw new Error(
                `Telra daemon exited before becoming ready (signal=${childExitSignal}, runtimeDir=${runtimeDir})`,
              );
            }
            await new Promise((r) => setTimeout(r, LOCK_POLL_INTERVAL_MS));
            break;
          }
          await new Promise((r) => setTimeout(r, LOCK_POLL_INTERVAL_MS));
        }
      } finally {
        child.removeListener("exit", onExit);
        child.removeListener("error", onError);
      }
    } finally {
      startLock.release();
    }
  }

  throw new Error(`Timed out waiting for telra daemon to start (runtimeDir=${runtimeDir})`);
}
