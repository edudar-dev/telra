// Waiting for a watched worker to fail or go idle, or for a message to `main`.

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
  /** Emits `worker_status`, `main_message`, and `shutdown`. */
  events: Pick<EventEmitter, "on" | "off">;
  listWorkers: (conversationId?: string, options?: { strict?: boolean }) => WorkerSummary[];
}

export interface WaitOptions {
  ids?: string[];
  timeoutSec?: number;
  conversationId?: string;
  mode?: WaitMode;
  /** Aborted when the caller has gone, so nothing is delivered to this wait. */
  signal?: AbortSignal;
}

export interface WaitResult {
  reason: "worker_idle" | "all_idle" | "worker_error" | "main_message" | "timeout";
  worker?: WorkerSummary;
  message?: MainInboxMessage;
  workers: WorkerSummary[];
}

export function waitForWorkerEvent(
  sources: WaitSources,
  options?: WaitOptions,
): Promise<WaitResult> {
  const { registry, inbox, events, listWorkers } = sources;
  const watchIds = options?.ids?.length ? new Set(options.ids) : null;
  const scope = normalizeConversationId(options?.conversationId);
  const hasConvFilter = scope.length > 0;
  const mode: WaitMode = options?.mode ?? "any";
  const timeoutMs = Math.max(100, (options?.timeoutSec ?? 60) * 1000);
  const listScoped = () => (hasConvFilter ? listWorkers(scope, { strict: true }) : listWorkers());

  if (options?.signal?.aborted) {
    return Promise.resolve({ reason: "timeout", workers: listScoped() });
  }

  const isWorkerQuiescent = (worker: WorkerRecord): boolean =>
    worker.status === "idle" &&
    worker.inFlightPrompts === 0 &&
    worker.peerQueue.length === 0 &&
    worker.pendingPermissions.size === 0;

  // `all_idle` also covers what the watched workers spawned, which they may be waiting on.
  const isWatched = (workerId: string): boolean => {
    if (!watchIds || watchIds.has(workerId)) return true;
    if (mode !== "all_idle") return false;
    const ancestorIds = registry.workers.get(workerId)?.ancestorIds ?? [];
    return ancestorIds.some((ancestorId) => watchIds.has(ancestorId));
  };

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

  const matching = inbox.messages.find(
    (m) =>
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
      if (watchIds && !watchIds.has(worker.workerId)) continue;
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
      options?.signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      cleanup();
      resolve({ reason: "timeout", workers: listScoped() });
    };

    const onStatus = (workerId: string, status: WorkerStatus, summary: WorkerSummary) => {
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
    events.on("main_message", onMainMessage);
    events.on("shutdown", onAbort);
    options?.signal?.addEventListener("abort", onAbort);
  });
}
