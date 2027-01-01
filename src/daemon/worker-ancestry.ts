import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

/** A program that prints every process as a `pid ppid` line. */
type ProcessLister = [file: string, args: string[]];

// Absolute paths, so that PATH cannot substitute another program.
function processListers(): ProcessLister[] {
  if (process.platform !== "win32") {
    const ps = fs.existsSync("/bin/ps") ? "/bin/ps" : "/usr/bin/ps";
    return [[ps, ["-A", "-o", "pid=,ppid="]]];
  }
  const system32 = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const script = fileURLToPath(new URL("./list-process-parents.js", import.meta.url));
  const query =
    'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }';
  return [
    // Several times faster to start than PowerShell, but policy can disable it.
    [path.join(system32, "cscript.exe"), ["//nologo", "//E:JScript", script]],
    [
      path.join(system32, "WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-Command", query],
    ],
  ];
}

async function runProcessLister(
  [file, args]: ProcessLister,
  timeoutMs: number,
): Promise<Map<number, number>> {
  const { stdout } = await execFileAsync(file, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
  });
  const parents = new Map<number, number>();
  for (const line of stdout.split("\n")) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (pid && parent) parents.set(pid, parent);
  }
  // cscript can exit successfully after a script error, and a partial table hides a worker.
  if (!parents.has(process.pid)) throw new Error(`${file} did not list this process`);
  return parents;
}

/**
 * Every process's parent, by pid. Asynchronous, so that pooled daemon connections are
 * seen to close while a slow listing runs.
 */
export async function listProcessParents(timeoutMs: number): Promise<Map<number, number>> {
  const deadline = Date.now() + timeoutMs;
  let failure: unknown = new Error("no time left to list processes");
  for (const lister of processListers()) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    try {
      return await runProcessLister(lister, remainingMs);
    } catch (err) {
      failure = err;
    }
  }
  throw failure;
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
 * Whether this process descends from the daemon's the agent, as whatever a worker starts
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
