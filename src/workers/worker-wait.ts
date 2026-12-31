// Waiting for a watched worker to fail or go idle, or, for `main`, for a message to it.

import type { EventEmitter } from "node:events";
import type { MainInbox } from "./main-inbox.ts";
import {
  normalizeConversationId,
  type MainInboxMessage,
  type WaitMode,
  type WorkerStatus,
  type WorkerSummary,
} from "../types.ts";
import type { WorkerRecord } from "./worker-record.ts";
import type { WorkerRegistry } from "./worker-registry.ts";
import { toWorkerSummary } from "./worker-views.ts";

export interface WaitSources {
  registry: WorkerRegistry;
  inbox: MainInbox;
  /** Emits `worker_status`, `worker_cancelled`, `main_message`, and `shutdown`. */
  events: Pick<EventEmitter, "on" | "off">;
  listWorkers: (conversationId?: string, options?: { strict?: boolean }) => WorkerSummary[];
}

export interface WaitOptions {
  ids?: string[];
  timeoutSec?: number;
  conversationId?: string;
  mode?: WaitMode;
  /**
   * The worker that waits. The wait then watches only workers it spawned, directly or
   * indirectly, leaves messages to `main` for the main chat, and ends with its turn.
   */
  callerWorkerId?: string;
  /** Aborted when the caller has gone, so nothing is delivered to this wait. */
  signal?: AbortSignal;
}

export interface WaitResult {
  reason:
    | "worker_idle"
    | "all_idle"
    | "worker_error"
    | "main_message"
    | "timeout"
    /** Only for a wait with a `callerWorkerId`. */
    | "no_workers"
    | "cancelled";
  worker?: WorkerSummary;
  message?: MainInboxMessage;
  workers: WorkerSummary[];
}

export function waitForWorkerEvent(
  sources: WaitSources,
  options?: WaitOptions,
): Promise<WaitResult> {
  const { registry, inbox, events, listWorkers } = sources;
  const callerId = options?.callerWorkerId;
  const watchIds = options?.ids?.length ? new Set(options.ids) : null;
  const scope = normalizeConversationId(options?.conversationId);
  const hasConvFilter = scope.length > 0;
  const mode: WaitMode = options?.mode ?? "any";
  const timeoutMs = Math.max(100, (options?.timeoutSec ?? 60) * 1000);

  const ancestorsOf = (workerId: string) => registry.workers.get(workerId)?.ancestorIds ?? [];

  // `all_idle` also covers what the watched workers spawned, which they may be waiting on.
  const isWatched = (workerId: string): boolean => {
    if (callerId && !ancestorsOf(workerId).includes(callerId)) return false;
    if (!watchIds || watchIds.has(workerId)) return true;
    if (mode !== "all_idle") return false;
    return ancestorsOf(workerId).some((ancestorId) => watchIds.has(ancestorId));
  };

  const listScoped = (): WorkerSummary[] => {
    const workers = hasConvFilter ? listWorkers(scope, { strict: true }) : listWorkers();
    // A waiting worker is told about the workers it watches and no others.
    return callerId ? workers.filter((worker) => isWatched(worker.worker_id)) : workers;
  };

  const hasOpenWatched = (): boolean =>
    Array.from(registry.workers.values()).some(
      (worker) => worker.status !== "closed" && isWatched(worker.workerId),
    );

  if (options?.signal?.aborted) {
    return Promise.resolve({ reason: "timeout", workers: listScoped() });
  }

  const isWorkerQuiescent = (worker: WorkerRecord): boolean =>
    worker.status === "idle" &&
    worker.inFlightPrompts === 0 &&
    worker.peerQueue.length === 0 &&
    worker.pendingPermissions.size === 0;

  const areAllWatchedIdle = (): boolean => {
    for (const id of watchIds ?? []) {
      const worker = registry.workers.get(id);
      if (!worker) return false;
      if (hasConvFilter && worker.conversationId !== scope) return false;
    }

    let watchedActiveCount = 0;
    for (const worker of registry.workers.values()) {
      if (hasConvFilter && worker.conversationId !== scope) continue;
      if (!isWatched(worker.workerId) || worker.status === "closed") continue;
      watchedActiveCount += 1;
      if (!isWorkerQuiescent(worker)) return false;
    }
    return watchedActiveCount > 0;
  };

  for (const worker of registry.workers.values()) {
    if (hasConvFilter && worker.conversationId !== scope) continue;
    if (!isWatched(worker.workerId)) continue;
    if (worker.status === "error") {
      return Promise.resolve({
        reason: "worker_error",
        worker: toWorkerSummary(worker, inbox.messages),
        workers: listScoped(),
      });
    }
  }

  if (callerId && !hasOpenWatched()) {
    return Promise.resolve({ reason: "no_workers", workers: listScoped() });
  }

  const matching = inbox.messages.find(
    (m) =>
      !callerId &&
      !inbox.waiterDeliveredIds.has(m.id) &&
      (!hasConvFilter || m.conversation_id === scope) &&
      (!watchIds || watchIds.has(m.sender)),
  );
  if (matching) {
    inbox.markDeliveredToWaiter(matching.id);
    return Promise.resolve({
      reason: "main_message",
      message: matching,
      workers: listScoped(),
    });
  }

  if (mode === "any") {
    for (const worker of registry.workers.values()) {
      if (hasConvFilter && worker.conversationId !== scope) continue;
      if (!isWatched(worker.workerId)) continue;
      if (worker.status === "idle") {
        return Promise.resolve({
          reason: "worker_idle",
          worker: toWorkerSummary(worker, inbox.messages),
          workers: listScoped(),
        });
      }
    }
  } else if (mode === "all_idle" && areAllWatchedIdle()) {
    return Promise.resolve({
      reason: "all_idle",
      workers: listScoped(),
    });
  }

  return new Promise((resolve) => {
    let done = false;

    const cleanup = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      events.off("worker_status", onStatus);
      events.off("main_message", onMainMessage);
      events.off("shutdown", onAbort);
      events.off("worker_cancelled", onCancelled);
      options?.signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      cleanup();
      resolve({ reason: "timeout", workers: listScoped() });
    };

    const endWithCallersTurn = () => {
      cleanup();
      resolve({ reason: "cancelled", workers: listScoped() });
    };

    const onCancelled = (workerId: string) => {
      if (workerId === callerId) endWithCallersTurn();
    };

    const onStatus = (workerId: string, status: WorkerStatus, summary: WorkerSummary) => {
      if (workerId === callerId && ["idle", "error", "closed"].includes(status)) {
        endWithCallersTurn();
        return;
      }
      if (hasConvFilter && summary.conversation_id !== scope) return;
      if (!isWatched(workerId)) return;
      if (status === "error") {
        cleanup();
        resolve({ reason: "worker_error", worker: summary, workers: listScoped() });
      } else if (mode === "any" && status === "idle") {
        cleanup();
        resolve({ reason: "worker_idle", worker: summary, workers: listScoped() });
      } else if (
        mode === "all_idle" &&
        (status === "idle" || status === "closed") &&
        areAllWatchedIdle()
      ) {
        cleanup();
        resolve({ reason: "all_idle", worker: summary, workers: listScoped() });
      } else if (callerId && status === "closed" && !hasOpenWatched()) {
        cleanup();
        resolve({ reason: "no_workers", workers: listScoped() });
      }
    };

    const onMainMessage = (msg: MainInboxMessage) => {
      if (hasConvFilter && msg.conversation_id !== scope) return;
      if (watchIds && !watchIds.has(msg.sender)) return;
      inbox.markDeliveredToWaiter(msg.id);
      cleanup();
      resolve({ reason: "main_message", message: msg, workers: listScoped() });
    };

    const timer = setTimeout(() => {
      cleanup();
      resolve({ reason: "timeout", workers: listScoped() });
    }, timeoutMs);

    events.on("worker_status", onStatus);
    if (callerId) {
      events.on("worker_cancelled", onCancelled);
    } else {
      events.on("main_message", onMainMessage);
    }
    events.on("shutdown", onAbort);
    options?.signal?.addEventListener("abort", onAbort);
  });
}
