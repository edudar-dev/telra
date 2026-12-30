import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { daemonHttpRequest } from "./daemon-client.ts";
import { isProcessAlive } from "./file-lock.ts";
import { readRuntimeInfo } from "./runtime.ts";

const DAEMON_PROBE_TIMEOUT_MS = 5_000;
const PROCESS_LIST_TIMEOUT_MS = 10_000;

/** Every process's parent, as `pid ppid` lines. */
function listProcessParents(): string {
  const options = {
    encoding: "utf8",
    timeout: PROCESS_LIST_TIMEOUT_MS,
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
    return execFileSync(powershell, ["-NoProfile", "-Command", script], options);
  }
  const ps = fs.existsSync("/bin/ps") ? "/bin/ps" : "/usr/bin/ps";
  return execFileSync(ps, ["-A", "-o", "pid=,ppid="], options);
}

function ancestorPids(): Set<number> {
  const parents = new Map<number, number>();
  for (const line of listProcessParents().split("\n")) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (pid && parent) parents.set(pid, parent);
  }
  const ancestors = new Set<number>();
  // Stops on a cycle, which reused pids can produce on Windows.
  for (let pid = process.ppid; pid > 1 && !ancestors.has(pid); pid = parents.get(pid) ?? 0) {
    ancestors.add(pid);
  }
  return ancestors;
}

async function findWorkerRootPid(): Promise<number | null> {
  const info = readRuntimeInfo();
  if (!info) return null;
  try {
    const res = await daemonHttpRequest<{ acp_pid?: number | null }>(
      info,
      "GET",
      "/health",
      undefined,
      DAEMON_PROBE_TIMEOUT_MS,
    );
    if (res.status !== 200) throw new Error(`daemon health check returned HTTP ${res.status}`);
    // A daemon from before `acp_pid` can only be checked as a whole.
    return res.data.acp_pid === undefined ? info.pid : res.data.acp_pid;
  } catch (err) {
    if (!isProcessAlive(info.pid) || readRuntimeInfo()?.token !== info.token) return null;
    throw err;
  }
}

/**
 * Whether this process descends from the daemon's `agy acp`, as the server a worker's agy
 * starts does. Ancestry rather than an environment variable, which a worker can unset. A
 * worker's shell can still detach a process from this tree. Answers yes when it cannot
 * tell.
 */
export async function isServedToWorker(): Promise<boolean> {
  try {
    const rootPid = await findWorkerRootPid();
    return rootPid !== null && ancestorPids().has(rootPid);
  } catch (err) {
    process.stderr.write(`Telra: cannot rule out a worker client, serving nothing: ${err}\n`);
    return true;
  }
}
