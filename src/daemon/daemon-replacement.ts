// Replaces an idle daemon that an upgrade left behind.

import type { RuntimeInfo } from "../types.ts";
import { type BuildIdentity, installedBuild, runningBuild } from "./daemon-build.ts";
import { daemonHttpRequest } from "./daemon-client.ts";
import { ensureDaemonRunning } from "./daemon-launch.ts";
import { readRuntimeInfo } from "./runtime.ts";

interface ReportedBuild {
  install_root?: string;
  version?: string;
  build_id?: string;
}

function runs(reported: ReportedBuild, build: BuildIdentity): boolean {
  return reported.version === build.version && reported.build_id === build.buildId;
}

/**
 * Whether the daemon is from this folder and runs neither the caller's build nor the one
 * in the folder now. A caller that predates an upgrade thus keeps the daemon it matches,
 * and a daemon from another folder stays, so two installs cannot replace each other.
 */
function isLeftOver(reported: ReportedBuild, caller: BuildIdentity): boolean {
  if (reported.install_root !== caller.installRoot || runs(reported, caller)) return false;
  // The caller may itself predate an upgrade, so what is on disk decides.
  return !runs(reported, installedBuild());
}

async function ask<T>(info: RuntimeInfo, method: "GET" | "POST", path: string): Promise<T> {
  const res = await daemonHttpRequest<T>(info, method, path);
  if (res.status !== 200) throw new Error(`Daemon answered HTTP ${res.status} to ${path}`);
  return res.data;
}

/** Whether `info` is out of date: the daemon agreed to stop, or another caller stopped it. */
async function retireIfLeftOver(
  info: RuntimeInfo,
  caller: BuildIdentity,
  runtimeDir?: string,
): Promise<boolean> {
  try {
    if (!isLeftOver(await ask<ReportedBuild>(info, "GET", "/health"), caller)) return false;
    return (await ask<{ stopping: boolean }>(info, "POST", "/shutdown-if-idle")).stopping;
  } catch (err) {
    if (readRuntimeInfo(runtimeDir)?.token !== info.token) return true;
    throw err;
  }
}

/** `ensureDaemonRunning`, replacing an idle daemon of another build from the same folder. */
export async function ensureCurrentDaemonRunning(
  options: { runtimeDir?: string; caller?: BuildIdentity } = {},
): Promise<RuntimeInfo> {
  const info = await ensureDaemonRunning(options);
  const caller = options.caller ?? runningBuild();
  if (!(await retireIfLeftOver(info, caller, options.runtimeDir))) return info;
  return ensureDaemonRunning(options);
}
