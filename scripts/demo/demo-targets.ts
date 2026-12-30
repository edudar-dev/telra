import { daemonHttpRequest } from "../../src/daemon/daemon-client.ts";
import type { readRuntimeInfo } from "../../src/daemon/runtime.ts";
import type { WorkerStatus, WorkerSummary } from "../../src/types.ts";
import type { WorkerManager } from "../../src/workers/worker-manager.ts";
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

async function waitForHttpWorkerStatus(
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

/** Drives a running daemon over its HTTP API, and throws when the daemon refuses a call. */
export function httpTarget(info: NonNullable<ReturnType<typeof readRuntimeInfo>>): SeedTarget {
  async function call<T>(
    method: "GET" | "POST",
    urlPath: string,
    failure: string,
    body?: unknown,
  ): Promise<T> {
    const res = await daemonHttpRequest<T>(info, method, urlPath, body);
    if (res.status >= 400) {
      throw new Error(`${failure}: HTTP ${res.status} ${JSON.stringify(res.data)}`);
    }
    return res.data;
  }

  const scope = (worker: PlannedWorker, workerId: string) => ({
    worker_id: workerId,
    conversation_id: worker.conversationId,
  });

  return {
    spawn: (worker, prompt) =>
      call(
        "POST",
        "/workers/spawn",
        `Failed to spawn ${worker.name}`,
        spawnRequest(worker, prompt),
      ),
    followUp: async (worker, workerId, prompt) => {
      await call("POST", "/workers/follow-up", `Failed to follow up ${worker.name}`, {
        ...scope(worker, workerId),
        prompt,
        interrupt: false,
      });
    },
    steer: async (worker, workerId) => {
      if (!worker.steerPrompt) return;
      await call("POST", "/workers/steer", `Failed to steer ${worker.name}`, {
        ...scope(worker, workerId),
        prompt: worker.steerPrompt,
      });
    },
    close: async (worker, workerId) => {
      await call(
        "POST",
        "/workers/close",
        `Failed to close ${worker.name}`,
        scope(worker, workerId),
      );
    },
    waitForStatus: async (worker, workerId, statuses) => {
      await waitForHttpWorkerStatus(info, worker.conversationId, workerId, statuses);
    },
    listWorkers: async (conversationId) => {
      const data = await call<{ workers?: WorkerSummary[] }>(
        "GET",
        `/workers?conversation_id=${encodeURIComponent(conversationId)}`,
        `Failed to list workers for ${conversationId}`,
      );
      return data.workers ?? [];
    },
  };
}
