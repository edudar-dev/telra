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
 * Whether the daemon is from this folder but not from the build in it now. A daemon
 * from another folder stays, so that two installs cannot replace each other in turn.
 */
function isLeftOver(reported: ReportedBuild, caller: BuildIdentity): boolean {
  if (reported.install_root !== caller.installRoot || runs(reported, caller)) return false;
  // The caller may itself predate an upgrade, so what is on disk decides.
  return !runs(reported, installedBuild());
}

/** Whether the daemon agreed to stop, or had already gone. */
async function retire(info: RuntimeInfo, runtimeDir?: string): Promise<boolean> {
  try {
    const res = await daemonHttpRequest<{ stopping?: boolean }>(info, "POST", "/shutdown-if-idle");
    return res.data.stopping === true;
  } catch (err) {
    // Another caller may have stopped it between the two requests.
    if (readRuntimeInfo(runtimeDir)?.token !== info.token) return true;
    throw err;
  }
}

/** `ensureDaemonRunning`, replacing an idle daemon of another build from the same folder. */
export async function ensureCurrentDaemonRunning(
  options: { runtimeDir?: string; caller?: BuildIdentity } = {},
): Promise<RuntimeInfo> {
  const info = await ensureDaemonRunning(options);
  const { data } = await daemonHttpRequest<ReportedBuild>(info, "GET", "/health");
  if (!isLeftOver(data, options.caller ?? runningBuild())) return info;
  if (!(await retire(info, options.runtimeDir))) return info;
  return ensureDaemonRunning(options);
}
