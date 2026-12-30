// Which copy of the plugin a daemon or its caller runs.

import { getBuildInfo, INSTALL_ROOT, resolveBuildInfo } from "../version.ts";

export interface BuildIdentity {
  /** The folder the code was loaded from. */
  installRoot: string;
  version: string;
  buildId: string;
}

/** The build this process loaded at startup. */
export function runningBuild(): BuildIdentity {
  const { version, buildId } = getBuildInfo();
  return { installRoot: INSTALL_ROOT, version, buildId };
}

/** The build a process started now would load, which an upgrade changes. */
export function installedBuild(): BuildIdentity {
  const { version, buildId } = resolveBuildInfo();
  return { installRoot: INSTALL_ROOT, version, buildId };
}
