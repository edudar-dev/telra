import { daemonHttpRequest } from "../src/daemon-client.ts";
import type { readRuntimeInfo } from "../src/runtime.ts";
import type { WorkerStatus, WorkerSummary } from "../src/types.ts";
import type { WorkerManager } from "../src/worker-manager.ts";
import type { PlannedWorker } from "./demo-plan.ts";

/** How the seeding loop drives a daemon. */
export interface SeedTarget {
  spawn(
    worker: PlannedWorker,
    prompt: string,
  ): Promise<{ worker_id: string; status: WorkerStatus }>;
  followUp(worker: PlannedWorker, workerId: string, prompt: string): Promise<void>;
  steer(worker: PlannedWorker, workerId: string): Promise<void>;
  close(worker: PlannedWorker, workerId: string): Promise<void>;
  /** Returns when the worker reaches one of the statuses, or after a timeout. */
  waitForStatus(
    worker: PlannedWorker,
    workerId: string,
    statuses: readonly WorkerStatus[],
  ): Promise<void>;
  listWorkers(conversationId: string): Promise<readonly WorkerSummary[]>;
}

function spawnRequest(worker: PlannedWorker, prompt: string) {
  return {
    conversation_id: worker.conversationId,
    name: worker.name,
    prompt,
    model: worker.model,
    thought_level: worker.thoughtLevel,
    mode: worker.mode,
    cwd: process.cwd(),
  };
}

/** Drives the daemon running in this process. */
export function directTarget(manager: WorkerManager): SeedTarget {
  return {
    spawn: (worker, prompt) => manager.spawnWorker(spawnRequest(worker, prompt)),
    followUp: async (worker, workerId, prompt) => {
      await manager.followUpWorker(workerId, prompt, false, worker.conversationId);
    },
    steer: async (worker, workerId) => {
      await manager.steerWorker(
        workerId,
        worker.steerPrompt ?? "Adjust scope to focus on critical paths first.",
        { conversationId: worker.conversationId },
      );
      await delay(80);
    },
    close: async (worker, workerId) => {
      await manager.closeWorker(workerId, worker.conversationId);
    },
    waitForStatus: async (_worker, workerId, statuses) => {
      await waitForWorkerStatus(manager, workerId, statuses);
    },
    listWorkers: async (conversationId) => manager.listWorkers(conversationId, { strict: true }),
  };
}

function waitForWorkerStatus(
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
