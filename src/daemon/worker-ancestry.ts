import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { daemonHttpRequest } from "./daemon-client.ts";
import { isProcessAlive } from "./file-lock.ts";
import { readRuntimeInfo } from "./runtime.ts";

const DAEMON_PROBE_TIMEOUT_MS = 5_000;
const PROCESS_LIST_TIMEOUT_MS = 10_000;
const execFileAsync = promisify(execFile);

export interface WorkerCheckOptions {
  /** Where the daemon's runtime file is; the default location when absent. */
  runtimeDir?: string;
  probeTimeoutMs?: number;
  listTimeoutMs?: number;
}

/** Every process's parent, as `pid ppid` lines. */
async function readProcessTable(timeoutMs: number): Promise<string> {
  const options = {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
  } as const;
  // Absolute paths, so that PATH cannot substitute another program.
  if (process.platform === "win32") {
    const powershell = path.join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32/WindowsPowerShell/v1.0/powershell.exe",
    );
    const script =
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }';
    return (await execFileAsync(powershell, ["-NoProfile", "-Command", script], options)).stdout;
  }
  const ps = fs.existsSync("/bin/ps") ? "/bin/ps" : "/usr/bin/ps";
  return (await execFileAsync(ps, ["-A", "-o", "pid=,ppid="], options)).stdout;
}

/**
 * Every process's parent, by pid. Asynchronous, so that pooled daemon connections are
 * seen to close while a slow listing runs.
 */
export async function listProcessParents(timeoutMs: number): Promise<Map<number, number>> {
  const parents = new Map<number, number>();
  for (const line of (await readProcessTable(timeoutMs)).split("\n")) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (pid && parent) parents.set(pid, parent);
  }
  return parents;
}

async function ancestorPids(listTimeoutMs: number): Promise<Set<number>> {
  const parents = await listProcessParents(listTimeoutMs);
  const ancestors = new Set<number>();
  // Stops on a cycle, which reused pids can produce on Windows.
  for (let pid = process.ppid; pid > 1 && !ancestors.has(pid); pid = parents.get(pid) ?? 0) {
    ancestors.add(pid);
  }
  return ancestors;
}

async function findWorkerRootPid(
  runtimeDir: string | undefined,
  probeTimeoutMs: number,
): Promise<number | null> {
  const info = readRuntimeInfo(runtimeDir);
  if (!info) return null;
  try {
    const res = await daemonHttpRequest<{ acp_pid?: number | null }>(
      info,
      "GET",
      "/health",
      undefined,
      probeTimeoutMs,
    );
    if (res.status !== 200) throw new Error(`daemon health check returned HTTP ${res.status}`);
    // A daemon from before `acp_pid` can only be checked as a whole.
    return res.data.acp_pid === undefined ? info.pid : res.data.acp_pid;
  } catch (err) {
    if (!isProcessAlive(info.pid) || readRuntimeInfo(runtimeDir)?.token !== info.token) return null;
    throw err;
  }
}

/**
 * Whether this process descends from the daemon's `agy acp`, as whatever a worker starts
 * does. Ancestry rather than an environment variable, which a worker can unset. A
 * worker's shell can still detach a process from this tree. Answers yes when it cannot
 * tell.
 */
export async function isStartedByWorker({
  runtimeDir,
  probeTimeoutMs = DAEMON_PROBE_TIMEOUT_MS,
  listTimeoutMs = PROCESS_LIST_TIMEOUT_MS,
}: WorkerCheckOptions = {}): Promise<boolean> {
  try {
    const rootPid = await findWorkerRootPid(runtimeDir, probeTimeoutMs);
    return rootPid !== null && (await ancestorPids(listTimeoutMs)).has(rootPid);
  } catch (err) {
    process.stderr.write(`Telra: cannot rule out a worker, assuming one: ${err}\n`);
    return true;
  }
}
