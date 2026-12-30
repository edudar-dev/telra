import { daemonHttpRequest } from "../src/daemon-client.ts";
import type { readRuntimeInfo } from "../src/runtime.ts";
import type { WorkerStatus, WorkerSummary } from "../src/types.ts";
import type { WorkerManager } from "../src/worker-manager.ts";

export function waitForWorkerStatus(
  manager: WorkerManager,
  workerId: string,
  targets: readonly WorkerStatus[],
  timeoutMs = 5_000,
): Promise<WorkerStatus> {
  const current = manager.listWorkers().find((w) => w.worker_id === workerId)?.status;
  if (current && targets.includes(current)) {
    return Promise.resolve(current);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      manager.off("worker_status", onStatus);
      const fallback =
        manager.listWorkers().find((w) => w.worker_id === workerId)?.status ?? "running";
      resolve(fallback);
    }, timeoutMs);
    const onStatus = (id: string, status: WorkerStatus) => {
      if (id === workerId && targets.includes(status)) {
        clearTimeout(timer);
        manager.off("worker_status", onStatus);
        resolve(status);
      }
    };
    manager.on("worker_status", onStatus);
  });
}

export async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForHttpWorkerStatus(
  info: NonNullable<ReturnType<typeof readRuntimeInfo>>,
  conversationId: string,
  workerId: string,
  targets: readonly WorkerStatus[],
  timeoutMs = 5_000,
): Promise<WorkerStatus> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus: WorkerStatus = "running";
  while (Date.now() < deadline) {
    const listRes = await daemonHttpRequest<{ workers: WorkerSummary[] }>(
      info,
      "GET",
      `/workers?conversation_id=${encodeURIComponent(conversationId)}`,
    );
    const match = listRes.data.workers?.find((item) => item.worker_id === workerId);
    if (match) {
      lastStatus = match.status;
      if (targets.includes(match.status)) return match.status;
    }
    await delay(60);
  }
  return lastStatus;
}
