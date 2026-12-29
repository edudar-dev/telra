import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RuntimeInfo } from "./types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

export function removeRuntimeInfo(runtimeDir = getRuntimeDir()): void {
  try {
    fs.unlinkSync(getRuntimeFilePath(runtimeDir));
  } catch {
    // Ignore missing file.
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

export async function ensureDaemonRunning(options?: {
  runtimeDir?: string;
  startupTimeoutMs?: number;
}): Promise<RuntimeInfo> {
  const runtimeDir = options?.runtimeDir ?? getRuntimeDir();
  const existing = readRuntimeInfo(runtimeDir);
  if (existing) {
    const probe = await probeDaemonHealth(existing);
    if (probe.healthy) {
      return existing;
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
  }

  ensurePrivateDir(runtimeDir);
  const daemonScript = path.join(__dirname, "daemon.ts");
  const logPath = path.join(runtimeDir, "daemon.log");
  const logFd = fs.openSync(logPath, "a", 0o600);

  const child = spawn(process.execPath, [daemonScript], {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", logFd, logFd],
    env: {
      ...process.env,
      TELRA_RUNTIME_DIR: runtimeDir,
    },
  });
  child.unref();
  fs.closeSync(logFd);

  const deadline = Date.now() + (options?.startupTimeoutMs ?? 10_000);
  while (Date.now() < deadline) {
    const info = readRuntimeInfo(runtimeDir);
    if (info && (await isDaemonHealthy(info))) {
      return info;
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  throw new Error(`Timed out waiting for telra daemon to start (runtimeDir=${runtimeDir})`);
}
