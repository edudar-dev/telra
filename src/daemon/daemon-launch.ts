import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { probeDaemonHealth } from "./daemon-client.ts";
import { isLiveLockHeld, isProcessAlive, tryAcquireFileLock } from "./file-lock.ts";
import { type Host, parseHost } from "./host.ts";
import {
  ensurePrivateDir,
  getDaemonLockPath,
  getDaemonStartLockPath,
  getRuntimeDir,
  readRuntimeInfo,
} from "./runtime.ts";
import type { RuntimeInfo } from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCK_POLL_INTERVAL_MS = 80;

/** Launch Codex outside the replaceable plugin cache and keep its default workspace private. */
function codexWorkspace(runtimeDir: string): string {
  const workspace = path.join(runtimeDir, "workspace");
  const entry = fs.lstatSync(workspace, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) {
    throw new Error(`Refusing to use ${workspace} as the Codex workspace: expected a directory.`);
  }
  ensurePrivateDir(workspace);
  return fs.realpathSync.native(workspace);
}

async function checkExistingDaemon(runtimeDir: string, host: Host): Promise<RuntimeInfo | null> {
  const existing = readRuntimeInfo(runtimeDir, { host });
  if (!existing) return null;
  const probe = await probeDaemonHealth(existing);
  if (probe.healthy) {
    return existing;
  }
  // A daemon removes runtime.json before it stops listening, so the probe can fail
  // because it was shutting down; that one is gone, not unhealthy.
  if (readRuntimeInfo(runtimeDir, { host })?.token !== existing.token) {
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
  host?: Host;
  runtimeDir?: string;
  startupTimeoutMs?: number;
}): Promise<RuntimeInfo> {
  const host = parseHost(options?.host ?? process.env.TELRA_HOST);
  const runtimeDir = options?.runtimeDir ?? getRuntimeDir({ ...process.env, TELRA_HOST: host });
  const immediate = await checkExistingDaemon(runtimeDir, host);
  if (immediate) return immediate;

  ensurePrivateDir(runtimeDir);
  const startLockPath = getDaemonStartLockPath(runtimeDir);
  const daemonLockPath = getDaemonLockPath(runtimeDir);
  const deadline = Date.now() + (options?.startupTimeoutMs ?? 10_000);

  while (Date.now() < deadline) {
    const startLock = tryAcquireFileLock(startLockPath);
    if (!startLock) {
      const info = await checkExistingDaemon(runtimeDir, host);
      if (info) return info;
      await new Promise((r) => setTimeout(r, LOCK_POLL_INTERVAL_MS));
      continue;
    }

    try {
      // Re-check after acquiring the start lock in case another caller just finished starting.
      const existing = await checkExistingDaemon(runtimeDir, host);
      if (existing) return existing;

      // If a daemon process already holds daemon.lock (e.g., started directly or by a crashed
      // spawner), wait for it to finish writing runtime.json instead of spawning another one.
      if (isLiveLockHeld(daemonLockPath)) {
        while (Date.now() < deadline) {
          const info = await checkExistingDaemon(runtimeDir, host);
          if (info) return info;
          if (!isLiveLockHeld(daemonLockPath)) break;
          await new Promise((r) => setTimeout(r, LOCK_POLL_INTERVAL_MS));
        }
        continue;
      }

      const daemonScript = path.join(__dirname, "..", "daemon.ts");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        TELRA_HOST: host,
        TELRA_RUNTIME_DIR: runtimeDir,
      };
      let cwd: string | undefined;
      if (host === "codex") {
        cwd = codexWorkspace(runtimeDir);
        env.PWD = cwd;
        // Keep relative overrides anchored to the launch directory, outside the workspace.
        env.TELRA_RUNTIME_DIR = path.resolve(runtimeDir);
        const stateDir = env.TELRA_STATE_DIR?.trim();
        if (stateDir) env.TELRA_STATE_DIR = path.resolve(stateDir);
        const agentsDir = env.TELRA_AGENTS_DIR?.trim();
        if (agentsDir) env.TELRA_AGENTS_DIR = path.resolve(agentsDir);
      }
      const logPath = path.join(runtimeDir, "daemon.log");
      const logFd = fs.openSync(logPath, "a", 0o600);

      let childExitCode: number | null = null;
      let childExitSignal: NodeJS.Signals | null = null;
      let childExited = false;
      let childSpawnError: Error | null = null;

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(process.execPath, [daemonScript], {
          cwd,
          detached: true,
          windowsHide: true,
          stdio: ["ignore", logFd, logFd],
          env,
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
          const info = await checkExistingDaemon(runtimeDir, host);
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
