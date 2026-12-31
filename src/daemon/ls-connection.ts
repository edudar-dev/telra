import type { RuntimeInfo } from "../types.ts";
import { daemonHttpRequest } from "./daemon-client.ts";
import { isStartedByWorker, type WorkerCheckOptions } from "./worker-ancestry.ts";

/**
 * Tells the daemon where the app's local service is, from this process's environment.
 * Does nothing under a worker: `agy acp` gives a worker's commands a service of its own,
 * which would replace the app's and stop archived conversations closing their workers.
 */
export async function syncLsConnectionFromEnv(
  info: RuntimeInfo,
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; workerCheck?: WorkerCheckOptions } = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS?.trim() ?? "";
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim() ?? "";
  if (!lsAddress || !csrfToken || (await isStartedByWorker(options.workerCheck))) {
    return false;
  }
  try {
    const res = await daemonHttpRequest<{ ok?: boolean }>(
      info,
      "POST",
      "/archive-watcher/config",
      { ls_address: lsAddress, csrf_token: csrfToken },
      options.timeoutMs ?? 1_000,
    );
    return res.status === 200 && res.data?.ok === true;
  } catch {
    return false;
  }
}
