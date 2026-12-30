import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import {
  AcpClient,
  AcpTimeoutError,
  pickPermissionOption,
  type AcpMcpServerHttp,
} from "./acp-client.ts";
import { loadAgentRole } from "./agent-roles.ts";
import { truncateEventFields, truncateUtf8String } from "./event-limits.ts";
import { LoopbackMcpServer } from "./loopback-mcp.ts";
import { applySessionUpdate } from "./session-updates.ts";
import {
  DEFAULT_MAX_AUTO_MENTION_HOPS,
  DEFAULT_MAX_CLOSED_WORKERS,
  DEFAULT_MAX_SPAWN_DEPTH,
  MAX_CLOSED_WORKER_ENTRIES,
  MAX_EVENT_FIELD_BYTES,
  MAX_PERMISSION_TITLE_BYTES,
  extractOrderedConfigEntries,
  normalizeConversationId,
  WorkerError,
  type AckMainMessagesResult,
  type CloseConversationResult,
  type CloseWorkerResult,
  type ConversationSummary,
  type FollowUpWorkerResult,
  type MainInboxMessage,
  type PaneSummaryResult,
  type PermissionOption,
  type PollEventsResult,
  type PostMessageResult,
  type SpawnWorkerInput,
  type SpawnWorkerResult,
  type WaitMode,
  type WorkerConfigInput,
  type WorkerEvent,
  type WorkerMode,
  type WorkerResultPayload,
  type WorkerStatus,
  type WorkerSummary,
} from "./types.ts";
import {
  assertDescendant,
  assertNotMorePermissive,
  formatCompletionNotice,
  getModePermissiveness,
  isMorePermissive,
  MODE_PERMISSIVENESS,
  resolveChildCwd,
} from "./worker-limits.ts";
import {
  dispatchAutoMentions,
  extractMentionTokens,
  formatPeerSender,
  resolvePeerRecipient,
} from "./worker-mentions.ts";
import type { QueuedPeerMessage, WorkerRecord } from "./worker-record.ts";
import {
  buildConversationSummaries,
  buildPaneSummaryResult,
  buildPollEventsResult,
  buildWorkerResult,
  toCompactWorkerSummaries,
  toWorkerSummary,
} from "./worker-views.ts";

export { extractMentionTokens };

export interface WorkerManagerOptions {
  acpCommand?: string;
  acpArgs?: string[];
  acpEnv?: NodeJS.ProcessEnv;
  sandbox?: boolean;
  processPerSession?: boolean;
  enableLoopbackMcp?: boolean;
  enableAutoMentionHandoff?: boolean;
  maxAutoMentionHops?: number;
  maxSpawnDepth?: number;
  maxClosedWorkers?: number;
  agentsDir?: string;
  cancelSettleTimeoutMs?: number;
  acpRequestTimeoutMs?: number;
}

function createSpawnCancelledError(signal?: AbortSignal): WorkerError {
  const reason: unknown = signal?.reason;
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason.trim()
        ? reason.trim()
        : "Spawn cancelled before completion";
  return new WorkerError("SPAWN_CANCELLED", message, undefined, 499);
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(createSpawnCancelledError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => {});
      reject(createSpawnCancelledError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function validateWorkerMode(mode: unknown): WorkerMode | undefined {
  if (mode === undefined) return undefined;
  if (typeof mode !== "string") {
    throw new WorkerError(
      "INVALID_INPUT",
      `Invalid argument "mode": expected one of ${Object.keys(MODE_PERMISSIVENESS).join(", ")}, got ${mode === null ? "null" : typeof mode}`,
      { argument: "mode", reason: "invalid_type" },
      400,
    );
  }
  const trimmed = mode.trim();
  if (getModePermissiveness(trimmed) === undefined) {
    throw new WorkerError(
      "INVALID_INPUT",
      `Invalid argument "mode": expected one of ${Object.keys(MODE_PERMISSIVENESS).join(", ")}, got ${JSON.stringify(trimmed)}`,
      { argument: "mode", reason: "invalid_enum" },
      400,
    );
  }
  return trimmed as WorkerMode;
}

function resolveMaxSpawnDepth(value: number | undefined): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return DEFAULT_MAX_SPAWN_DEPTH;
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
function compactClosedWorker(worker: WorkerRecord): void {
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

export class WorkerManager extends EventEmitter {
  private options: WorkerManagerOptions;
  private acp: AcpClient;
  private loopbackMcp: LoopbackMcpServer | null = null;
  private workers = new Map<string, WorkerRecord>();
  private sessionToWorker = new Map<string, string>();
  private mainInbox: MainInboxMessage[] = [];
  private waiterDeliveredIds = new Set<string>();
  private activeWorkerByConversation = new Map<string, string>();
  private closedWorkerOrder: string[] = [];
  private focusSeq = 0;
  private focusConversationId: string | null = null;
  private started = false;

  constructor(options: WorkerManagerOptions = {}) {
    super();
    this.options = options;
    this.acp = new AcpClient({
      command: options.acpCommand,
      args: options.acpArgs,
      env: options.acpEnv,
      sandbox: options.sandbox ?? true,
      processPerSession: options.processPerSession ?? false,
      requestTimeoutMs: options.acpRequestTimeoutMs,
      onSessionUpdate: (params) => this.handleSessionUpdate(params),
      onPermissionRequest: (id, params) => this.handlePermissionRequest(id, params),
      onStderr: (line) => {
        if (process.env.TELRA_DEBUG === "1") {
          process.stderr.write(`[acp] ${line}\n`);
        }
      },
      onExit: (code, signal) => {
        for (const worker of this.workers.values()) {
          if (worker.status === "closed") continue;
          for (const [key, perm] of Array.from(worker.pendingPermissions.entries())) {
            worker.pendingPermissions.delete(key);
            perm.resolve({ outcome: { outcome: "cancelled" } });
            this.appendEvent(worker, {
              type: "permission_resolved",
              request_id: perm.requestId,
              decision: "cancelled",
              status: "cancelled",
            });
          }
          if (worker.status !== "idle") {
            worker.error = `ACP process exited (code=${code}, signal=${signal})`;
            worker.inFlightPrompts = 0;
            this.resolveAllWaiters(worker);
            this.setWorkerStatus(worker, "error");
          }
        }
      },
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.options.enableLoopbackMcp !== false) {
      this.loopbackMcp = new LoopbackMcpServer({
        postMessage: (senderId, recipient, body) => {
          this.getBusCallerOrThrow(senderId);
          return this.handlePostMessage(senderId, recipient, body);
        },
        spawnWorker: (callerId, input, options) => {
          const caller = this.getBusCallerOrThrow(callerId);
          return this.spawnWorker(
            {
              ...input,
              conversation_id: caller.conversationId,
              parent_worker_id: caller.workerId,
            },
            options,
          );
        },
        followUpWorker: (callerId, workerId, prompt, interrupt) => {
          const caller = this.getBusCallerOrThrow(callerId);
          if (workerId === caller.workerId) {
            throw new WorkerError(
              "INVALID_INPUT",
              "A worker cannot follow up on itself",
              undefined,
              400,
            );
          }
          const target = this.getWorkerOrThrow(workerId, caller.conversationId);
          assertDescendant(caller, target);
          this.assertWorkerNotStarting(target);
          assertNotMorePermissive(caller, target);
          return this.followUpWorker(workerId, prompt, Boolean(interrupt), caller.conversationId);
        },
        getWorkerResult: (callerId, workerId, tailLines, allTurns) => {
          const caller = this.getBusCallerOrThrow(callerId);
          return this.getWorkerResult(workerId, tailLines, caller.conversationId, allTurns);
        },
        listWorkers: (callerId) => {
          const caller = this.getBusCallerOrThrow(callerId);
          const workers = this.listWorkers(caller.conversationId, { strict: true });
          return {
            conversation_id: caller.conversationId || null,
            workers: toCompactWorkerSummaries(workers),
          };
        },
        closeWorker: (callerId, workerId) => {
          const caller = this.getBusCallerOrThrow(callerId);
          assertDescendant(caller, this.getWorkerOrThrow(workerId, caller.conversationId));
          return this.closeWorker(workerId, caller.conversationId);
        },
      });
      await this.loopbackMcp.start();
    }
    this.started = true;
  }

  async shutdown(): Promise<void> {
    for (const worker of this.workers.values()) {
      for (const perm of worker.pendingPermissions.values()) {
        perm.resolve({ outcome: { outcome: "cancelled" } });
      }
      worker.pendingPermissions.clear();
      this.resolveAllWaiters(worker);
    }
    await this.acp.close();
    if (this.loopbackMcp) {
      await this.loopbackMcp.close();
      this.loopbackMcp = null;
    }
    this.started = false;
  }

  /** Whether exiting now would lose a worker, its result or a message to `main`. */
  holdsUnfinishedWork(): boolean {
    return (
      Array.from(this.workers.values()).some((worker) => worker.status !== "closed") ||
      this.mainInbox.some((message) => !this.waiterDeliveredIds.has(message.id))
    );
  }

  get acpPid(): number | null {
    return this.acp.pid;
  }

  get loopbackMcpUrl(): string | null {
    return this.loopbackMcp?.url ?? null;
  }

  private getWorkerOrThrow(workerId: string, conversationId?: string): WorkerRecord {
    const worker = this.workers.get(workerId);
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

  private getBusCallerOrThrow(callerWorkerId: string): WorkerRecord {
    const caller = this.workers.get(callerWorkerId);
    if (!caller) {
      throw new WorkerError(
        "WORKER_NOT_FOUND",
        `Caller worker not found: ${callerWorkerId}`,
        undefined,
        404,
      );
    }
    this.assertWorkerOpen(caller);
    return caller;
  }

  private assertWorkerOpen(worker: WorkerRecord): void {
    if (worker.status === "closed") {
      throw new WorkerError(
        "WORKER_CLOSED",
        `Worker is closed: ${worker.workerId}`,
        undefined,
        409,
      );
    }
  }

  private assertWorkerNotStarting(worker: WorkerRecord): void {
    if (worker.status === "starting") {
      throw new WorkerError(
        "WORKER_STARTING",
        `Worker is still starting: ${worker.workerId}`,
        undefined,
        409,
      );
    }
  }

  private appendEvent(worker: WorkerRecord, event: Omit<WorkerEvent, "seq" | "ts">): WorkerEvent {
    const truncated = truncateEventFields(event);
    const full: WorkerEvent = {
      seq: worker.nextSeq++,
      ts: new Date().toISOString(),
      ...truncated,
    };
    worker.events.push(full);
    worker.updatedAt = full.ts;
    this.emit("worker_event", worker.workerId, full);
    return full;
  }

  private setWorkerStatus(worker: WorkerRecord, status: WorkerStatus): void {
    const prev = worker.status;
    worker.status = status;
    worker.updatedAt = new Date().toISOString();
    if (prev !== status) {
      this.appendEvent(worker, {
        type: "status",
        worker_status: status,
        text: `${prev} -> ${status}`,
      });
      this.emit("worker_status", worker.workerId, status, toWorkerSummary(worker, this.mainInbox));
    }
  }

  private recomputeStatus(worker: WorkerRecord): void {
    if (worker.status === "closed") return;
    if (worker.pendingPermissions.size > 0) {
      this.setWorkerStatus(worker, "needs_permission");
      return;
    }
    if (worker.inFlightPrompts > 1) {
      this.setWorkerStatus(worker, "steering");
      return;
    }
    if (worker.inFlightPrompts === 1) {
      this.setWorkerStatus(worker, "running");
      return;
    }
    if (worker.error) {
      this.setWorkerStatus(worker, "error");
      return;
    }
    this.setWorkerStatus(worker, "idle");
  }

  private resolveAllWaiters(worker: WorkerRecord): void {
    const waiters = worker.promptSettleWaiters.splice(0, worker.promptSettleWaiters.length);
    for (const fn of waiters) fn();
  }

  private markPendingSteersApplied(worker: WorkerRecord): void {
    if (worker.pendingSteerSeqs.length === 0) return;
    const seqs = worker.pendingSteerSeqs.splice(0, worker.pendingSteerSeqs.length);
    for (const targetSeq of seqs) {
      const target = worker.events.find((e) => e.seq === targetSeq);
      if (target && target.type === "user_steer" && target.status === "pending") {
        target.status = "applied";
      }
      this.appendEvent(worker, {
        type: "user_steer_applied",
        target_seq: targetSeq,
        status: "applied",
      });
    }
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const workerId = this.sessionToWorker.get(sessionId);
    if (!workerId) return;
    const worker = this.workers.get(workerId);
    if (!worker || worker.status === "closed") return;

    const update = (params.update ?? params) as Record<string, unknown>;
    applySessionUpdate(worker, update, {
      markPendingSteersApplied: (w) => this.markPendingSteersApplied(w),
      appendEvent: (w, ev) => this.appendEvent(w, ev),
    });
  }

  private async handlePermissionRequest(
    requestId: string | number,
    params: Record<string, unknown>,
  ): Promise<{ outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }> {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const workerId = this.sessionToWorker.get(sessionId);
    if (!workerId) {
      return { outcome: { outcome: "cancelled" } };
    }
    const worker = this.workers.get(workerId);
    if (!worker || worker.status === "closed") {
      return { outcome: { outcome: "cancelled" } };
    }

    const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
    const toolCallId = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : undefined;
    const title = truncateUtf8String(
      typeof toolCall.title === "string" ? toolCall.title : "Permission requested",
      MAX_PERMISSION_TITLE_BYTES,
      { jsonEncoded: true },
    );
    const options: PermissionOption[] = Array.isArray(params.options)
      ? (params.options as PermissionOption[])
      : [];

    const key = String(requestId);
    const ts = new Date().toISOString();

    return new Promise((resolve) => {
      worker.pendingPermissions.set(key, {
        requestId,
        toolCallId,
        title,
        options,
        ts,
        resolve,
      });
      this.appendEvent(worker, {
        type: "permission_request",
        request_id: requestId,
        tool_call_id: toolCallId,
        title,
        options,
        status: "pending",
      });
      this.recomputeStatus(worker);
    });
  }

  private isWorkerActive(worker: WorkerRecord): boolean {
    return this.workers.has(worker.workerId) && worker.status !== "closed";
  }

  private async applyOrderedConfig(
    worker: WorkerRecord,
    config: WorkerConfigInput,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const ordered = extractOrderedConfigEntries(config);
    const warnings: string[] = [];

    for (const [key, value] of ordered) {
      if (!this.isWorkerActive(worker)) {
        break;
      }
      if (signal?.aborted) {
        throw createSpawnCancelledError(signal);
      }
      try {
        await this.acp.setConfigOption(
          {
            sessionId: worker.sessionId,
            configId: key,
            value,
          },
          signal ? { signal } : undefined,
        );
        if (!this.isWorkerActive(worker)) {
          break;
        }
        if (signal?.aborted) {
          throw createSpawnCancelledError(signal);
        }
        if (key === "model") worker.model = value;
        if (key === "thought_level") worker.thoughtLevel = value;
        if (key === "mode") worker.mode = value;
        this.appendEvent(worker, {
          type: "config_updated",
          config_key: key,
          config_value: value,
        });
      } catch (err) {
        if (!this.isWorkerActive(worker)) {
          break;
        }
        if (signal?.aborted) {
          throw createSpawnCancelledError(signal);
        }
        if (err instanceof AcpTimeoutError) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (key === "mode") {
          throw new WorkerError(
            "MODE_SET_FAILED",
            `Failed to set mode="${value}": ${msg}`,
            {
              worker_id: worker.workerId,
              mode: value,
            },
            502,
          );
        }
        const warning =
          key === "thought_level"
            ? `Unsupported thought_level "${value}": ${msg}`
            : `Failed to set ${key}="${value}": ${msg}`;
        warnings.push(warning);
        worker.warnings.push(warning);
        this.appendEvent(worker, {
          type: "warning",
          config_key: key,
          config_value: value,
          text: warning,
        });
      }
    }

    return warnings;
  }

  private rollbackSpawnedWorker(worker: WorkerRecord): void {
    this.loopbackMcp?.unregisterWorker(worker.workerId);
    if (this.workers.get(worker.workerId) === worker) {
      this.workers.delete(worker.workerId);
    }
    if (this.sessionToWorker.get(worker.sessionId) === worker.workerId) {
      this.sessionToWorker.delete(worker.sessionId);
    }
    worker.peerQueue.length = 0;
    worker.inFlightPrompts = 0;
    this.resolveAllWaiters(worker);
    worker.status = "closed";
  }

  private dispatchPrompt(
    worker: WorkerRecord,
    text: string,
    promptId: string,
    options?: { isPeerDelivery?: boolean; autoMentionHopCount?: number },
  ): void {
    if (!this.isWorkerActive(worker)) {
      return;
    }
    if (options?.isPeerDelivery) {
      if (typeof options.autoMentionHopCount === "number") {
        worker.autoMentionHopCount = options.autoMentionHopCount;
      }
    } else {
      worker.autoMentionHopCount = 0;
    }

    worker.inFlightPrompts += 1;
    worker.error = undefined;
    this.recomputeStatus(worker);

    this.acp
      .prompt({ sessionId: worker.sessionId, text })
      .then((res) => {
        if (!this.isWorkerActive(worker)) {
          worker.inFlightPrompts = 0;
          return;
        }
        const stopReason = typeof res?.stopReason === "string" ? res.stopReason : "end_turn";
        worker.inFlightPrompts = Math.max(0, worker.inFlightPrompts - 1);
        if (worker.inFlightPrompts === 0) {
          const completedTurnText = worker.currentTurnText;
          const messagedThisTurn = new Set(worker.messagedRecipientsThisTurn);
          worker.messagedRecipientsThisTurn.clear();
          if (completedTurnText.trim().length > 0) {
            worker.assistantChunks.push(completedTurnText);
          }
          worker.currentTurnText = "";
          this.resolveAllWaiters(worker);
          if (stopReason !== "cancelled" && this.options.enableAutoMentionHandoff !== false) {
            dispatchAutoMentions({
              workers: this.workers,
              worker,
              turnText: completedTurnText,
              messagedThisTurn,
              maxHops: this.options.maxAutoMentionHops ?? DEFAULT_MAX_AUTO_MENTION_HOPS,
              appendEvent: (w, ev) => this.appendEvent(w, ev),
              postMessage: (senderId, recipient, body, opts) =>
                this.handlePostMessage(senderId, recipient, body, opts),
            });
          }
          this.drainPeerQueueIfIdle(worker);
          if (stopReason !== "cancelled") this.notifyParentOfFinishedTurn(worker);
        }
        this.recomputeStatus(worker);
        this.emit("prompt_settled", worker.workerId, promptId, stopReason, worker.inFlightPrompts);
      })
      .catch((err: unknown) => {
        if (!this.isWorkerActive(worker)) {
          worker.inFlightPrompts = 0;
          return;
        }
        worker.inFlightPrompts = Math.max(0, worker.inFlightPrompts - 1);
        const message = err instanceof Error ? err.message : String(err);
        this.appendEvent(worker, {
          type: "error",
          prompt_id: promptId,
          text: message,
        });
        if (worker.inFlightPrompts === 0) {
          worker.messagedRecipientsThisTurn.clear();
          if (worker.currentTurnText.trim().length > 0) {
            worker.assistantChunks.push(worker.currentTurnText);
          }
          worker.currentTurnText = "";
          worker.error = message;
          this.resolveAllWaiters(worker);
          // Without a process the notice cannot run, and would only fail the parent too.
          if (this.acp.pid !== null) this.notifyParentOfFinishedTurn(worker);
        }
        this.recomputeStatus(worker);
      });
  }

  private drainPeerQueueIfIdle(worker: WorkerRecord): void {
    if (
      worker.status === "closed" ||
      worker.status === "starting" ||
      worker.inFlightPrompts > 0 ||
      worker.pendingPermissions.size > 0 ||
      worker.peerQueue.length === 0
    ) {
      return;
    }
    const next = worker.peerQueue.shift();
    if (!next) return;
    // The recipient's mode may have been raised while the message waited.
    if (next.senderMode !== undefined && isMorePermissive(worker.mode, next.senderMode)) {
      const warning = `Dropped a queued message from ${next.sender}: this worker is now more permissive than its sender.`;
      worker.warnings.push(warning);
      this.appendEvent(worker, { type: "warning", text: warning });
      this.drainPeerQueueIfIdle(worker);
      return;
    }
    this.dispatchPeerMessage(worker, next, `peer-${crypto.randomUUID().slice(0, 8)}`);
  }

  private dispatchPeerMessage(
    target: WorkerRecord,
    message: QueuedPeerMessage,
    promptId: string,
  ): void {
    this.appendEvent(target, {
      type: "peer_message",
      sender: message.sender,
      recipient: target.workerId,
      text: message.body,
      status: "delivered",
    });
    const text = message.isNotice
      ? message.body
      : `[Message from ${formatPeerSender(this.workers, message.sender)}]\n${message.body}`;
    this.dispatchPrompt(target, text, promptId, {
      isPeerDelivery: true,
      autoMentionHopCount: message.autoMentionHopCount,
    });
  }

  /** Starts the message's turn now if the target is free, and queues it otherwise. */
  private deliverPeerMessage(
    target: WorkerRecord,
    message: QueuedPeerMessage,
    promptId: string,
  ): "immediate" | "queued" {
    if (
      target.inFlightPrompts === 0 &&
      target.pendingPermissions.size === 0 &&
      target.status !== "closed" &&
      target.status !== "starting"
    ) {
      this.dispatchPeerMessage(target, message, promptId);
      return "immediate";
    }
    target.peerQueue.push(message);
    this.appendEvent(target, {
      type: "peer_message",
      sender: message.sender,
      recipient: target.workerId,
      text: message.body,
      status: "queued",
    });
    return "queued";
  }

  /** A child that may not message its parent still has to be able to say it is done. */
  private notifyParentOfFinishedTurn(child: WorkerRecord): void {
    if (child.inFlightPrompts > 0 || !child.parentWorkerId) return;
    const parent = this.workers.get(child.parentWorkerId);
    if (!parent || parent.status === "closed" || !isMorePermissive(parent.mode, child.mode)) {
      return;
    }
    // Only the latest notice about a child is worth a turn.
    parent.peerQueue = parent.peerQueue.filter(
      (queued) => !(queued.isNotice && queued.sender === child.workerId),
    );
    this.deliverPeerMessage(
      parent,
      {
        sender: child.workerId,
        body: formatCompletionNotice(child),
        ts: new Date().toISOString(),
        autoMentionHopCount: child.autoMentionHopCount,
        isNotice: true,
      },
      `notice-${crypto.randomUUID().slice(0, 8)}`,
    );
  }

  private resolveUniqueWorkerName(conversationId: string, baseName: string): string {
    const activeNames = new Set<string>();
    for (const worker of this.workers.values()) {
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

  async spawnWorker(
    input: SpawnWorkerInput,
    options?: { signal?: AbortSignal },
  ): Promise<SpawnWorkerResult> {
    const signal = options?.signal;
    let parentWorkerId: string | undefined;
    let depth = 0;
    let ancestorIds: readonly string[] = [];
    let conversationId = normalizeConversationId(input.conversation_id);
    const requestedMode = validateWorkerMode(input.mode);
    let cwd = input.cwd?.trim() || process.cwd();
    let effectiveMode: WorkerMode = requestedMode ?? "auto";

    const rawAgent = typeof input.agent === "string" ? input.agent.trim() : "";
    const loadedRole = rawAgent ? loadAgentRole(rawAgent, this.options.agentsDir) : null;

    const rawParentId =
      typeof input.parent_worker_id === "string" ? input.parent_worker_id.trim() : "";
    if (rawParentId) {
      const parent = this.getWorkerOrThrow(
        rawParentId,
        input.conversation_id !== undefined ? conversationId : undefined,
      );
      this.assertWorkerOpen(parent);
      const maxSpawnDepth = resolveMaxSpawnDepth(this.options.maxSpawnDepth);
      depth = parent.depth + 1;
      if (depth > maxSpawnDepth) {
        throw new WorkerError(
          "MAX_SPAWN_DEPTH_EXCEEDED",
          `Cannot spawn child worker: depth ${depth} exceeds maxSpawnDepth (${maxSpawnDepth})`,
          {
            max_spawn_depth: maxSpawnDepth,
            current_depth: parent.depth,
            requested_depth: depth,
            parent_worker_id: parent.workerId,
          },
          409,
        );
      }
      if (!parent.mode) {
        throw new WorkerError(
          "MODE_NOT_APPLIED",
          `Cannot spawn child worker: parent worker ${parent.workerId} has no applied mode`,
          { parent_worker_id: parent.workerId },
          409,
        );
      }
      const parentMode = parent.mode;
      effectiveMode = requestedMode ?? (parentMode as WorkerMode);
      const requestedRank = getModePermissiveness(effectiveMode);
      const parentRank = getModePermissiveness(parentMode);
      if (parentRank !== undefined && requestedRank !== undefined && requestedRank > parentRank) {
        throw new WorkerError(
          "MODE_ESCALATION_DENIED",
          `Cannot spawn child worker with mode "${effectiveMode}": exceeds parent mode "${parentMode}"`,
          {
            parent_worker_id: parent.workerId,
            parent_mode: parentMode,
            requested_mode: effectiveMode,
          },
          403,
        );
      }
      parentWorkerId = parent.workerId;
      conversationId = parent.conversationId;
      ancestorIds = [...parent.ancestorIds, parent.workerId];
      const requestedCwd = input.cwd?.trim();
      cwd = requestedCwd ? resolveChildCwd(parent, requestedCwd) : parent.cwd;
    }

    if (signal?.aborted) {
      throw createSpawnCancelledError(signal);
    }

    await this.start();
    await raceWithAbort(this.acp.ensureStarted(), signal);

    if (signal?.aborted) {
      throw createSpawnCancelledError(signal);
    }

    const workerId = `w-${crypto.randomUUID().slice(0, 8)}`;
    const mcpServers: AcpMcpServerHttp[] = [];
    if (this.loopbackMcp) {
      const token = this.loopbackMcp.registerWorker(workerId);
      mcpServers.push({
        type: "http",
        name: "telra_bus",
        url: this.loopbackMcp.url,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }],
      });
    }

    let sessionRes: { sessionId: string; [key: string]: unknown };
    try {
      sessionRes = await this.acp.newSession({ cwd, mcpServers }, signal ? { signal } : undefined);
    } catch (err) {
      this.loopbackMcp?.unregisterWorker(workerId);
      if (signal?.aborted) {
        throw createSpawnCancelledError(signal);
      }
      throw err;
    }
    if (parentWorkerId) {
      const currentParent = this.workers.get(parentWorkerId);
      if (!currentParent || currentParent.status === "closed") {
        this.loopbackMcp?.unregisterWorker(workerId);
        throw new WorkerError(
          "WORKER_CLOSED",
          `Parent worker was closed while spawning child: ${parentWorkerId}`,
          undefined,
          409,
        );
      }
    }
    if (signal?.aborted) {
      this.loopbackMcp?.unregisterWorker(workerId);
      throw createSpawnCancelledError(signal);
    }
    const sessionId = sessionRes.sessionId;
    if (!sessionId) {
      this.loopbackMcp?.unregisterWorker(workerId);
      throw new Error("ACP session/new did not return sessionId");
    }

    const requestedBaseName = input.name?.trim() || loadedRole?.agent || workerId;
    const resolvedName = this.resolveUniqueWorkerName(conversationId, requestedBaseName);
    const effectivePrompt = loadedRole?.body
      ? `${loadedRole.body}\n\n${input.prompt}`
      : input.prompt;

    const now = new Date().toISOString();
    const worker: WorkerRecord = {
      workerId,
      conversationId,
      ...(parentWorkerId ? { parentWorkerId } : {}),
      ancestorIds,
      depth,
      name: resolvedName,
      cwd,
      sessionId,
      model: "",
      thoughtLevel: "",
      mode: "",
      status: "starting",
      inFlightPrompts: 0,
      nextSeq: 1,
      events: [],
      pendingSteerSeqs: [],
      pendingPermissions: new Map(),
      toolStates: new Map(),
      modifiedFiles: new Set(),
      assistantChunks: [],
      currentTurnText: "",
      messagedRecipientsThisTurn: new Set(),
      autoMentionHopCount: 0,
      peerQueue: [],
      warnings: [],
      createdAt: now,
      updatedAt: now,
      promptSettleWaiters: [],
    };

    this.workers.set(workerId, worker);
    this.sessionToWorker.set(sessionId, workerId);

    // Strict ordering: model -> thought_level -> mode
    let warnings: string[];
    try {
      warnings = await this.applyOrderedConfig(
        worker,
        {
          model: input.model,
          thought_level: input.thought_level,
          mode: effectiveMode,
        },
        signal,
      );
    } catch (err) {
      if (this.workers.get(workerId) === worker) {
        this.rollbackSpawnedWorker(worker);
      }
      throw err;
    }
    if (!this.isWorkerActive(worker)) {
      throw new WorkerError(
        "WORKER_CLOSED",
        `Worker was closed during spawn: ${workerId}`,
        undefined,
        409,
      );
    }
    if (signal?.aborted) {
      this.rollbackSpawnedWorker(worker);
      throw createSpawnCancelledError(signal);
    }

    this.activeWorkerByConversation.set(conversationId, workerId);

    const promptId = `p-${crypto.randomUUID().slice(0, 8)}`;
    this.appendEvent(worker, {
      type: "user_prompt",
      prompt_id: promptId,
      text: input.prompt,
    });
    this.dispatchPrompt(worker, effectivePrompt, promptId);

    return {
      worker_id: workerId,
      name: resolvedName,
      conversation_id: conversationId,
      ...(parentWorkerId ? { parent_worker_id: parentWorkerId } : {}),
      depth,
      status: worker.status,
      warnings,
    };
  }

  async setWorkerConfig(
    workerId: string,
    config: WorkerConfigInput,
    conversationId?: string,
  ): Promise<{ worker: WorkerSummary; warnings: string[] }> {
    const worker = this.getWorkerOrThrow(workerId, conversationId);
    this.assertWorkerOpen(worker);
    validateWorkerMode(config.mode);
    const warnings = await this.applyOrderedConfig(worker, config);
    return {
      worker: toWorkerSummary(worker, this.mainInbox),
      warnings,
    };
  }

  async steerWorker(
    workerId: string,
    prompt: string,
    options?: { denyPendingAndSteer?: boolean; conversationId?: string },
  ): Promise<{
    worker_id: string;
    status: WorkerStatus;
    seq: number;
    in_flight_prompts: number;
    denied_permission_ids: string[];
  }> {
    const worker = this.getWorkerOrThrow(workerId, options?.conversationId);
    this.assertWorkerOpen(worker);
    this.assertWorkerNotStarting(worker);

    const deniedIds: string[] = [];
    if (worker.pendingPermissions.size > 0) {
      if (!options?.denyPendingAndSteer) {
        const pendingIds = Array.from(worker.pendingPermissions.values()).map((p) => p.requestId);
        throw new WorkerError(
          "PERMISSION_PENDING",
          `Cannot steer while ${pendingIds.length} permission request(s) are open. Resolve them or pass deny_pending_and_steer: true.`,
          { pending_permission_ids: pendingIds },
          409,
        );
      }

      // Deny all open permissions first so agy acp does not reject P2 with -32603.
      for (const [key, perm] of Array.from(worker.pendingPermissions.entries())) {
        worker.pendingPermissions.delete(key);
        deniedIds.push(key);
        const outcome = pickPermissionOption(perm.options, "deny");
        perm.resolve(outcome);
        this.appendEvent(worker, {
          type: "permission_resolved",
          request_id: perm.requestId,
          decision: "deny",
          status: outcome.outcome.outcome === "cancelled" ? "cancelled" : "denied",
        });
      }
      // Flush the microtask queue so permission JSON-RPC responses are written
      // to acp.stdin strictly before the subsequent session/prompt (P2).
      await new Promise<void>((resolve) => setImmediate(resolve));
      this.assertWorkerOpen(worker);
      this.recomputeStatus(worker);
    }

    const promptId = `p-${crypto.randomUUID().slice(0, 8)}`;
    const steerEvent = this.appendEvent(worker, {
      type: "user_steer",
      prompt_id: promptId,
      status: "pending",
      text: prompt,
    });
    worker.pendingSteerSeqs.push(steerEvent.seq);

    this.dispatchPrompt(worker, prompt, promptId);

    return {
      worker_id: workerId,
      status: worker.status,
      seq: steerEvent.seq,
      in_flight_prompts: worker.inFlightPrompts,
      denied_permission_ids: deniedIds,
    };
  }

  async interruptWorker(
    workerId: string,
    prompt?: string,
    conversationId?: string,
  ): Promise<{ worker_id: string; status: WorkerStatus; cancelled: boolean; seq: number }> {
    const worker = this.getWorkerOrThrow(workerId, conversationId);
    this.assertWorkerOpen(worker);
    this.assertWorkerNotStarting(worker);

    // Cancel open permissions as well so cancellation settles cleanly.
    for (const [key, perm] of Array.from(worker.pendingPermissions.entries())) {
      worker.pendingPermissions.delete(key);
      perm.resolve({ outcome: { outcome: "cancelled" } });
      this.appendEvent(worker, {
        type: "permission_resolved",
        request_id: perm.requestId,
        decision: "cancelled",
        status: "cancelled",
      });
    }

    let cancelled = false;
    if (worker.inFlightPrompts > 0) {
      cancelled = true;
      const settled = new Promise<void>((resolve) => {
        const timeoutMs = this.options.cancelSettleTimeoutMs ?? 5_000;
        const timer = setTimeout(resolve, timeoutMs);
        worker.promptSettleWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      this.acp.cancel(worker.sessionId);
      await settled;
    }

    this.assertWorkerOpen(worker);

    let seq = worker.nextSeq - 1;
    if (typeof prompt === "string" && prompt.trim().length > 0) {
      const promptId = `p-${crypto.randomUUID().slice(0, 8)}`;
      const ev = this.appendEvent(worker, {
        type: "user_prompt",
        prompt_id: promptId,
        text: prompt,
      });
      seq = ev.seq;
      this.dispatchPrompt(worker, prompt, promptId);
    } else {
      this.recomputeStatus(worker);
    }

    return {
      worker_id: workerId,
      status: worker.status,
      cancelled,
      seq,
    };
  }

  async followUpWorker(
    workerId: string,
    prompt: string,
    interrupt = false,
    conversationId?: string,
  ): Promise<FollowUpWorkerResult> {
    const worker = this.getWorkerOrThrow(workerId, conversationId);
    this.assertWorkerOpen(worker);
    this.assertWorkerNotStarting(worker);
    if (interrupt) {
      const res = await this.interruptWorker(workerId, prompt, conversationId);
      return { worker_id: res.worker_id, status: res.status, mode: "interrupt", seq: res.seq };
    }
    if (worker.inFlightPrompts > 0) {
      const res = await this.steerWorker(workerId, prompt, { conversationId });
      return { worker_id: res.worker_id, status: res.status, mode: "steer", seq: res.seq };
    }
    const promptId = `p-${crypto.randomUUID().slice(0, 8)}`;
    const ev = this.appendEvent(worker, {
      type: "user_prompt",
      prompt_id: promptId,
      text: prompt,
    });
    this.dispatchPrompt(worker, prompt, promptId);
    return { worker_id: workerId, status: worker.status, mode: "prompt", seq: ev.seq };
  }

  resolvePermission(
    workerId: string,
    requestId: string | number,
    decision: string,
    conversationId?: string,
  ): { worker_id: string; request_id: string | number; decision: string; status: WorkerStatus } {
    const worker = this.getWorkerOrThrow(workerId, conversationId);
    const key = String(requestId);
    const perm = worker.pendingPermissions.get(key);
    if (!perm) {
      throw new WorkerError(
        "PERMISSION_NOT_FOUND",
        `Pending permission ${key} not found on worker ${workerId}`,
        undefined,
        404,
      );
    }
    worker.pendingPermissions.delete(key);
    const outcome = pickPermissionOption(perm.options, decision);
    perm.resolve(outcome);
    this.appendEvent(worker, {
      type: "permission_resolved",
      request_id: perm.requestId,
      decision,
      status: outcome.outcome.outcome === "cancelled" ? "cancelled" : decision,
    });
    this.recomputeStatus(worker);
    this.drainPeerQueueIfIdle(worker);
    return {
      worker_id: workerId,
      request_id: perm.requestId,
      decision,
      status: worker.status,
    };
  }

  private closeWorkerRecord(worker: WorkerRecord): void {
    for (const [key, perm] of Array.from(worker.pendingPermissions.entries())) {
      worker.pendingPermissions.delete(key);
      perm.resolve({ outcome: { outcome: "cancelled" } });
    }
    if (worker.inFlightPrompts > 0) {
      this.acp.cancel(worker.sessionId);
    }
    this.loopbackMcp?.unregisterWorker(worker.workerId);
    if (this.sessionToWorker.get(worker.sessionId) === worker.workerId) {
      this.sessionToWorker.delete(worker.sessionId);
    }
    worker.peerQueue.length = 0;
    worker.inFlightPrompts = 0;
    this.resolveAllWaiters(worker);
    this.setWorkerStatus(worker, "closed");
    compactClosedWorker(worker);
  }

  private pruneClosedWorkers(): void {
    const maxClosed = resolveMaxClosedWorkers(this.options.maxClosedWorkers);
    this.closedWorkerOrder = this.closedWorkerOrder.filter(
      (id) => this.workers.get(id)?.status === "closed",
    );
    while (this.closedWorkerOrder.length > maxClosed) {
      const victimId = this.closedWorkerOrder.shift();
      if (!victimId) break;
      const victim = this.workers.get(victimId);
      if (!victim) continue;
      this.workers.delete(victimId);
      if (this.sessionToWorker.get(victim.sessionId) === victimId) {
        this.sessionToWorker.delete(victim.sessionId);
      }
      if (this.activeWorkerByConversation.get(victim.conversationId) === victimId) {
        this.activeWorkerByConversation.delete(victim.conversationId);
      }
    }
  }

  async closeWorker(workerId: string, conversationId?: string): Promise<CloseWorkerResult> {
    const worker = this.getWorkerOrThrow(workerId, conversationId);
    if (worker.status !== "closed") {
      this.closeWorkerRecord(worker);
      this.closedWorkerOrder.push(worker.workerId);
      this.pruneClosedWorkers();
    }
    return { worker_id: workerId, status: worker.status };
  }

  listTrackedConversationIds(): string[] {
    const ids = new Set<string>();
    for (const worker of this.workers.values()) {
      if (worker.conversationId) {
        ids.add(worker.conversationId);
      }
    }
    for (const msg of this.mainInbox) {
      if (msg.conversation_id) {
        ids.add(msg.conversation_id);
      }
    }
    return Array.from(ids);
  }

  closeConversation(conversationId: string): CloseConversationResult {
    const scope = normalizeConversationId(conversationId);
    if (!scope) {
      return {
        conversation_id: "",
        closed_worker_ids: [],
        removed_messages: 0,
      };
    }

    const targets = new Map<string, WorkerRecord>();
    const queue: string[] = [];
    for (const worker of this.workers.values()) {
      if (worker.conversationId === scope) {
        targets.set(worker.workerId, worker);
        queue.push(worker.workerId);
      }
    }

    while (queue.length > 0) {
      const parentId = queue.shift();
      if (!parentId) continue;
      for (const worker of this.workers.values()) {
        if (worker.parentWorkerId === parentId && !targets.has(worker.workerId)) {
          targets.set(worker.workerId, worker);
          queue.push(worker.workerId);
        }
      }
    }

    const closedWorkerIds: string[] = [];
    for (const worker of targets.values()) {
      this.workers.delete(worker.workerId);
      this.sessionToWorker.delete(worker.sessionId);
      closedWorkerIds.push(worker.workerId);
    }

    if (closedWorkerIds.length > 0) {
      const removedSet = new Set(closedWorkerIds);
      this.closedWorkerOrder = this.closedWorkerOrder.filter((id) => !removedSet.has(id));
    }

    this.activeWorkerByConversation.delete(scope);
    if (this.focusConversationId === scope) {
      this.focusConversationId = null;
    }

    const prevInboxLength = this.mainInbox.length;
    const remainingInbox: MainInboxMessage[] = [];
    for (const msg of this.mainInbox) {
      if (msg.conversation_id === scope) {
        this.waiterDeliveredIds.delete(msg.id);
      } else {
        remainingInbox.push(msg);
      }
    }
    this.mainInbox = remainingInbox;
    const removedMessages = prevInboxLength - this.mainInbox.length;

    for (const worker of targets.values()) {
      this.closeWorkerRecord(worker);
    }

    return {
      conversation_id: scope,
      closed_worker_ids: closedWorkerIds,
      removed_messages: removedMessages,
    };
  }

  listWorkers(conversationId?: string, options?: { strict?: boolean }): WorkerSummary[] {
    const scope = normalizeConversationId(conversationId);
    const filterStrict = Boolean(options?.strict) || scope.length > 0;
    const all = Array.from(this.workers.values());
    const filtered = filterStrict ? all.filter((w) => w.conversationId === scope) : all;
    return filtered.map((w) => toWorkerSummary(w, this.mainInbox));
  }

  listConversations(): ConversationSummary[] {
    return buildConversationSummaries(this.workers.values());
  }

  recordPaneFocus(conversationId?: string): number {
    const scope = normalizeConversationId(conversationId);
    if (!scope) return this.focusSeq;
    this.focusSeq += 1;
    this.focusConversationId = scope;
    return this.focusSeq;
  }

  getPaneSummary(workerId?: string, conversationId?: string): PaneSummaryResult {
    return buildPaneSummaryResult({
      workers: this.workers,
      mainInbox: this.mainInbox,
      waiterDeliveredIds: this.waiterDeliveredIds,
      activeWorkerByConversation: this.activeWorkerByConversation,
      workerId,
      conversationId,
      focusSeq: this.focusSeq,
      focusConversationId: this.focusConversationId,
    });
  }

  pollEvents(workerId?: string, sinceSeq = 0, conversationId?: string): PollEventsResult {
    return buildPollEventsResult({
      workers: this.workers,
      mainInbox: this.mainInbox,
      waiterDeliveredIds: this.waiterDeliveredIds,
      activeWorkerByConversation: this.activeWorkerByConversation,
      workerId,
      sinceSeq,
      conversationId,
      focusSeq: this.focusSeq,
      focusConversationId: this.focusConversationId,
    });
  }

  getWorkerResult(
    workerId: string,
    tailLines?: number,
    conversationId?: string,
    allTurns = false,
  ): WorkerResultPayload {
    const worker = this.getWorkerOrThrow(workerId, conversationId);
    return buildWorkerResult(worker, this.mainInbox, tailLines, this.waiterDeliveredIds, allTurns);
  }

  async handlePostMessage(
    senderWorkerId: string,
    recipient: string,
    body: string,
    options?: { isAutoMention?: boolean; autoMentionHopCount?: number },
  ): Promise<PostMessageResult> {
    const messageId = `msg-${crypto.randomUUID().slice(0, 8)}`;
    const ts = new Date().toISOString();

    const sender = this.workers.get(senderWorkerId);
    const senderConv = sender?.conversationId ?? "";
    const resolved = resolvePeerRecipient(this.workers, recipient, senderConv);

    if (resolved.kind === "error") {
      return {
        ok: false,
        delivered: resolved.code,
        message_id: messageId,
        ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
      };
    }

    if (resolved.kind === "main") {
      if (sender) {
        if (!options?.isAutoMention) {
          sender.messagedRecipientsThisTurn.add("main");
        }
        this.appendEvent(sender, {
          type: "peer_message",
          sender: senderWorkerId,
          recipient: "main",
          text: body,
          status: "sent",
        });
      }
      const msg: MainInboxMessage = {
        id: messageId,
        conversation_id: senderConv,
        sender: senderWorkerId,
        ...(sender?.name && sender.name !== sender.workerId ? { sender_name: sender.name } : {}),
        body,
        ts,
      };
      this.mainInbox.push(msg);
      this.emit("main_message", msg);
      return {
        ok: true,
        delivered: "main_inbox",
        message_id: messageId,
        resolved_worker_id: "main",
        resolved_name: "main",
      };
    }

    const target = resolved.worker;
    // Defer the mode check until drainPeerQueueIfIdle while mode is still being applied.
    if (sender && target.status !== "starting" && isMorePermissive(target.mode, sender.mode)) {
      const message = `Cannot message ${target.name} (${target.workerId}): its mode "${target.mode}" is more permissive than yours ("${sender.mode}"). Put it in your answer instead.`;
      if (options?.isAutoMention) {
        sender.warnings.push(message);
        this.appendEvent(sender, { type: "warning", text: message });
      }
      return { ok: false, delivered: "recipient_more_permissive", message_id: messageId, message };
    }
    if (sender) {
      if (!options?.isAutoMention) {
        sender.messagedRecipientsThisTurn.add(target.workerId);
      }
      this.appendEvent(sender, {
        type: "peer_message",
        sender: senderWorkerId,
        recipient: target.workerId,
        text: body,
        status: "sent",
      });
    }

    const delivered = this.deliverPeerMessage(
      target,
      {
        sender: senderWorkerId,
        senderMode: sender?.mode,
        body,
        ts,
        autoMentionHopCount: options?.autoMentionHopCount,
      },
      `peer-${messageId}`,
    );
    return {
      ok: true,
      delivered,
      message_id: messageId,
      resolved_worker_id: target.workerId,
      resolved_name: target.name,
    };
  }

  getMainMessages(clear = false, conversationId?: string): MainInboxMessage[] {
    if (conversationId !== undefined) {
      const scope = normalizeConversationId(conversationId);
      const matching = this.mainInbox.filter((m) => m.conversation_id === scope);
      if (clear) {
        for (const m of matching) this.waiterDeliveredIds.delete(m.id);
        this.mainInbox = this.mainInbox.filter((m) => m.conversation_id !== scope);
      }
      return matching;
    }
    const msgs = [...this.mainInbox];
    if (clear) {
      this.mainInbox = [];
      this.waiterDeliveredIds.clear();
    }
    return msgs;
  }

  ackMainMessages(messageIds: string[], conversationId?: string): AckMainMessagesResult {
    const scope = normalizeConversationId(conversationId);
    const idSet = new Set(
      messageIds
        .filter((id) => typeof id === "string" && id.trim().length > 0)
        .map((id) => id.trim()),
    );
    const ackedIds: string[] = [];
    if (idSet.size > 0) {
      const remainingInbox: MainInboxMessage[] = [];
      for (const msg of this.mainInbox) {
        if (msg.conversation_id === scope && idSet.has(msg.id)) {
          ackedIds.push(msg.id);
          this.waiterDeliveredIds.delete(msg.id);
        } else {
          remainingInbox.push(msg);
        }
      }
      this.mainInbox = remainingInbox;
    }
    const remaining = this.mainInbox.filter((m) => m.conversation_id === scope).length;
    return { acked_ids: ackedIds, remaining };
  }

  waitForEvent(options?: {
    ids?: string[];
    timeoutSec?: number;
    conversationId?: string;
    mode?: WaitMode;
    /** Aborted when the caller has gone, so nothing is delivered to this wait. */
    signal?: AbortSignal;
  }): Promise<{
    reason: "worker_idle" | "all_idle" | "worker_error" | "main_message" | "timeout";
    worker?: WorkerSummary;
    message?: MainInboxMessage;
    workers: WorkerSummary[];
  }> {
    const watchIds = options?.ids?.length ? new Set(options.ids) : null;
    const scope = normalizeConversationId(options?.conversationId);
    const hasConvFilter = scope.length > 0;
    const mode: WaitMode = options?.mode ?? "any";
    const timeoutMs = Math.max(100, (options?.timeoutSec ?? 60) * 1000);
    const listScoped = () =>
      hasConvFilter ? this.listWorkers(scope, { strict: true }) : this.listWorkers();

    const isWorkerQuiescent = (worker: WorkerRecord): boolean =>
      worker.status === "idle" &&
      worker.inFlightPrompts === 0 &&
      worker.peerQueue.length === 0 &&
      worker.pendingPermissions.size === 0;

    const areAllWatchedIdle = (): boolean => {
      if (watchIds) {
        let watchedActiveCount = 0;
        for (const id of watchIds) {
          const worker = this.workers.get(id);
          if (!worker) return false;
          if (hasConvFilter && worker.conversationId !== scope) return false;
          if (worker.status === "closed") continue;
          watchedActiveCount += 1;
          if (!isWorkerQuiescent(worker)) return false;
        }
        return watchedActiveCount > 0;
      }

      let watchedActiveCount = 0;
      for (const worker of this.workers.values()) {
        if (hasConvFilter && worker.conversationId !== scope) continue;
        if (worker.status === "closed") continue;
        watchedActiveCount += 1;
        if (!isWorkerQuiescent(worker)) return false;
      }
      return watchedActiveCount > 0;
    };

    for (const worker of this.workers.values()) {
      if (hasConvFilter && worker.conversationId !== scope) continue;
      if (watchIds && !watchIds.has(worker.workerId)) continue;
      if (worker.status === "error") {
        return Promise.resolve({
          reason: "worker_error",
          worker: toWorkerSummary(worker, this.mainInbox),
          workers: listScoped(),
        });
      }
    }

    if (this.mainInbox.length > 0) {
      const matching = this.mainInbox.find(
        (m) =>
          (!hasConvFilter || m.conversation_id === scope) && (!watchIds || watchIds.has(m.sender)),
      );
      if (matching) {
        this.waiterDeliveredIds.add(matching.id);
        return Promise.resolve({
          reason: "main_message",
          message: matching,
          workers: listScoped(),
        });
      }
    }

    if (mode === "any") {
      for (const worker of this.workers.values()) {
        if (hasConvFilter && worker.conversationId !== scope) continue;
        if (watchIds && !watchIds.has(worker.workerId)) continue;
        if (worker.status === "idle") {
          return Promise.resolve({
            reason: "worker_idle",
            worker: toWorkerSummary(worker, this.mainInbox),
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
        this.off("worker_status", onStatus);
        this.off("main_message", onMainMessage);
        options?.signal?.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        cleanup();
        resolve({ reason: "timeout", workers: listScoped() });
      };

      const onStatus = (workerId: string, status: WorkerStatus, summary: WorkerSummary) => {
        if (hasConvFilter && summary.conversation_id !== scope) return;
        if (watchIds && !watchIds.has(workerId)) return;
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
        this.waiterDeliveredIds.add(msg.id);
        cleanup();
        resolve({ reason: "main_message", message: msg, workers: listScoped() });
      };

      const timer = setTimeout(() => {
        cleanup();
        resolve({ reason: "timeout", workers: listScoped() });
      }, timeoutMs);

      this.on("worker_status", onStatus);
      this.on("main_message", onMainMessage);
      options?.signal?.addEventListener("abort", onAbort);
    });
  }
}
