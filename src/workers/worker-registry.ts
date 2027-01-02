// Which workers exist: finding them by id, session and name, and what is kept of closed ones.

import { truncateUtf8String } from "./event-limits.ts";
import {
  DEFAULT_MAX_CLOSED_WORKERS,
  MAX_CLOSED_WORKER_ENTRIES,
  MAX_EVENT_FIELD_BYTES,
  normalizeConversationId,
  WorkerError,
} from "../types.ts";
import type { WorkerRecord } from "./worker-record.ts";

export function assertWorkerOpen(worker: WorkerRecord): void {
  if (worker.status === "closed") {
    throw new WorkerError("WORKER_CLOSED", `Worker is closed: ${worker.workerId}`, undefined, 409);
  }
}

export function assertWorkerNotStarting(worker: WorkerRecord): void {
  if (worker.status === "starting") {
    throw new WorkerError(
      "WORKER_STARTING",
      `Worker is still starting: ${worker.workerId}`,
      undefined,
      409,
    );
  }
}

function resolveMaxClosedWorkers(value: number | undefined): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return DEFAULT_MAX_CLOSED_WORKERS;
}

/**
 * Drop a closed worker's logs, keeping a capped copy of what get_worker_result
 * reports: the end of the latest answer and the last tool calls and files.
 */
export function compactClosedWorker(worker: WorkerRecord): void {
  const latestTurn = worker.currentTurnText.trim()
    ? worker.currentTurnText
    : (worker.assistantChunks.at(-1) ?? "");
  worker.assistantChunks = latestTurn
    ? [
        truncateUtf8String(latestTurn, MAX_EVENT_FIELD_BYTES, {
          jsonEncoded: true,
          keepTail: true,
        }),
      ]
    : [];
  worker.currentTurnText = "";
  worker.mcpCalls.clear();
  worker.toolStates = new Map(
    Array.from(worker.toolStates)
      .slice(-MAX_CLOSED_WORKER_ENTRIES)
      .map(([id, state]) => [id, { ...state, title: truncateUtf8String(state.title, 256) }]),
  );
  worker.modifiedFiles = new Set(
    Array.from(worker.modifiedFiles).slice(-MAX_CLOSED_WORKER_ENTRIES),
  );
  worker.events.length = 0;
  worker.pendingSteerSeqs.length = 0;
  worker.messagedRecipientsThisTurn.clear();
}

export class WorkerRegistry {
  /** The worker the pane shows in each conversation. */
  readonly activeWorkerByConversation = new Map<string, string>();
  private records = new Map<string, WorkerRecord>();
  private sessionToWorker = new Map<string, string>();
  private closedWorkerOrder: string[] = [];
  private maxClosedWorkers: number;

  constructor(maxClosedWorkers?: number) {
    this.maxClosedWorkers = resolveMaxClosedWorkers(maxClosedWorkers);
  }

  get workers(): ReadonlyMap<string, WorkerRecord> {
    return this.records;
  }

  add(worker: WorkerRecord): void {
    this.records.set(worker.workerId, worker);
    this.sessionToWorker.set(worker.sessionId, worker.workerId);
  }

  isActive(worker: WorkerRecord): boolean {
    return this.records.has(worker.workerId) && worker.status !== "closed";
  }

  /** The open worker that an ACP session belongs to. */
  findOpenBySession(sessionId: string): WorkerRecord | undefined {
    const workerId = this.sessionToWorker.get(sessionId);
    if (!workerId) return undefined;
    const worker = this.records.get(workerId);
    return worker?.status === "closed" ? undefined : worker;
  }

  getOrThrow(workerId: string, conversationId?: string): WorkerRecord {
    const worker = this.records.get(workerId);
    if (!worker) {
      throw new WorkerError("WORKER_NOT_FOUND", `Worker not found: ${workerId}`, undefined, 404);
    }
    if (conversationId !== undefined) {
      const scope = normalizeConversationId(conversationId);
      if (worker.conversationId !== scope) {
        throw new WorkerError(
          "WORKER_NOT_FOUND",
          `Worker ${workerId} does not belong to conversation ${scope || "(unscoped)"}`,
          undefined,
          404,
        );
      }
    }
    return worker;
  }

  getBusCallerOrThrow(callerWorkerId: string): WorkerRecord {
    const caller = this.records.get(callerWorkerId);
    if (!caller) {
      throw new WorkerError(
        "WORKER_NOT_FOUND",
        `Caller worker not found: ${callerWorkerId}`,
        undefined,
        404,
      );
    }
    assertWorkerOpen(caller);
    return caller;
  }

  uniqueName(conversationId: string, baseName: string): string {
    const activeNames = new Set<string>();
    for (const worker of this.records.values()) {
      if (worker.conversationId === conversationId && worker.status !== "closed") {
        activeNames.add(worker.name.toLowerCase());
      }
    }
    if (!activeNames.has(baseName.toLowerCase())) {
      return baseName;
    }
    let suffix = 2;
    while (activeNames.has(`${baseName}-${suffix}`.toLowerCase())) {
      suffix += 1;
    }
    return `${baseName}-${suffix}`;
  }

  /** Forgets a worker whose spawn did not finish. */
  remove(worker: WorkerRecord): void {
    if (this.records.get(worker.workerId) === worker) {
      this.records.delete(worker.workerId);
    }
    this.releaseSession(worker);
  }

  /** Stops routing the session's updates and permission requests to the worker. */
  releaseSession(worker: WorkerRecord): void {
    if (this.sessionToWorker.get(worker.sessionId) === worker.workerId) {
      this.sessionToWorker.delete(worker.sessionId);
    }
  }

  /** Keeps a closed worker for its result, and evicts the oldest ones beyond the limit. */
  retainClosed(worker: WorkerRecord): void {
    this.closedWorkerOrder.push(worker.workerId);
    this.closedWorkerOrder = this.closedWorkerOrder.filter(
      (id) => this.records.get(id)?.status === "closed",
    );
    while (this.closedWorkerOrder.length > this.maxClosedWorkers) {
      const victimId = this.closedWorkerOrder.shift();
      if (!victimId) break;
      const victim = this.records.get(victimId);
      if (!victim) continue;
      this.records.delete(victimId);
      this.releaseSession(victim);
      if (this.activeWorkerByConversation.get(victim.conversationId) === victimId) {
        this.activeWorkerByConversation.delete(victim.conversationId);
      }
    }
  }

  /** Forgets the conversation's workers and their descendants, and returns them. */
  removeConversation(scope: string): WorkerRecord[] {
    const targets = new Map<string, WorkerRecord>();
    const queue: string[] = [];
    for (const worker of this.records.values()) {
      if (worker.conversationId === scope) {
        targets.set(worker.workerId, worker);
        queue.push(worker.workerId);
      }
    }

    while (queue.length > 0) {
      const parentId = queue.shift();
      if (!parentId) continue;
      for (const worker of this.records.values()) {
        if (worker.parentWorkerId === parentId && !targets.has(worker.workerId)) {
          targets.set(worker.workerId, worker);
          queue.push(worker.workerId);
        }
      }
    }

    for (const worker of targets.values()) {
      this.records.delete(worker.workerId);
      this.sessionToWorker.delete(worker.sessionId);
    }
    this.closedWorkerOrder = this.closedWorkerOrder.filter((id) => !targets.has(id));
    this.activeWorkerByConversation.delete(scope);

    return Array.from(targets.values());
  }
}
