import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { AcpClient, AcpTimeoutError, type AcpMcpServerHttp } from "./acp-client.ts";
import { loadAgentRole } from "./agent-roles.ts";
import { LoopbackMcpServer } from "./loopback-mcp.ts";
import { MainInbox } from "./main-inbox.ts";
import { PeerMessages } from "./peer-messages.ts";
import { PendingPermissions, type PermissionOutcome } from "./pending-permissions.ts";
import { applySessionUpdate } from "./session-updates.ts";
import {
  DEFAULT_MAX_SPAWN_DEPTH,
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
  type PollEventsResult,
  type PostMessageResult,
  type SpawnWorkerInput,
  type SpawnWorkerResult,
  type WaitMode,
  type WorkerConfigInput,
  type WorkerMode,
  type WorkerResultPayload,
  type WorkerStatus,
  type WorkerSummary,
} from "./types.ts";
import {
  assertDescendant,
  assertNotMorePermissive,
  getModePermissiveness,
  MODE_PERMISSIVENESS,
  resolveChildCwd,
} from "./worker-limits.ts";
import { WorkerActivity } from "./worker-activity.ts";
import { extractMentionTokens } from "./worker-mentions.ts";
import type { WorkerRecord } from "./worker-record.ts";
import {
  assertWorkerNotStarting,
  assertWorkerOpen,
  compactClosedWorker,
  WorkerRegistry,
} from "./worker-registry.ts";
import { resolveAllWaiters, WorkerTurns } from "./worker-turns.ts";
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

export class WorkerManager extends EventEmitter {
  private options: WorkerManagerOptions;
  private acp: AcpClient;
  private loopbackMcp: LoopbackMcpServer | null = null;
  private registry: WorkerRegistry;
  private inbox = new MainInbox();
  private activity: WorkerActivity;
  private permissions: PendingPermissions;
  private turns: WorkerTurns;
  private peers: PeerMessages;
  private focusSeq = 0;
  private focusConversationId: string | null = null;
  private started = false;

  constructor(options: WorkerManagerOptions = {}) {
    super();
    this.options = options;
    this.registry = new WorkerRegistry(options.maxClosedWorkers);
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
        for (const worker of this.registry.workers.values()) {
          if (worker.status === "closed") continue;
          this.permissions.cancelAll(worker);
          if (worker.status !== "idle") {
            worker.error = `ACP process exited (code=${code}, signal=${signal})`;
            worker.inFlightPrompts = 0;
            resolveAllWaiters(worker);
            this.activity.setStatus(worker, "error");
          }
        }
      },
    });
    this.activity = new WorkerActivity({
      eventAppended: (workerId, event) => this.emit("worker_event", workerId, event),
      statusChanged: (worker, status) =>
        this.emit(
          "worker_status",
          worker.workerId,
          status,
          toWorkerSummary(worker, this.inbox.messages),
        ),
    });
    this.permissions = new PendingPermissions(this.activity);
    this.turns = new WorkerTurns({
      acp: this.acp,
      registry: this.registry,
      activity: this.activity,
      permissions: this.permissions,
      cancelSettleTimeoutMs: options.cancelSettleTimeoutMs,
      report: {
        turnCompleted: (worker, turn) => this.peers.turnCompleted(worker, turn),
        turnFailed: (worker) => this.peers.notifyParentOfFinishedTurn(worker),
        promptSettled: (...args) => this.emit("prompt_settled", ...args),
      },
    });
    this.peers = new PeerMessages({
      registry: this.registry,
      inbox: this.inbox,
      activity: this.activity,
      turns: this.turns,
      onMainMessage: (message) => this.emit("main_message", message),
      enableAutoMentionHandoff: options.enableAutoMentionHandoff,
      maxAutoMentionHops: options.maxAutoMentionHops,
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.options.enableLoopbackMcp !== false) {
      this.loopbackMcp = new LoopbackMcpServer({
        postMessage: (senderId, recipient, body) => {
          this.registry.getBusCallerOrThrow(senderId);
          return this.handlePostMessage(senderId, recipient, body);
        },
        spawnWorker: (callerId, input, options) => {
          const caller = this.registry.getBusCallerOrThrow(callerId);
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
          const caller = this.registry.getBusCallerOrThrow(callerId);
          if (workerId === caller.workerId) {
            throw new WorkerError(
              "INVALID_INPUT",
              "A worker cannot follow up on itself",
              undefined,
              400,
            );
          }
          const target = this.registry.getOrThrow(workerId, caller.conversationId);
          assertDescendant(caller, target);
          assertWorkerNotStarting(target);
          assertNotMorePermissive(caller, target);
          return this.followUpWorker(workerId, prompt, Boolean(interrupt), caller.conversationId);
        },
        getWorkerResult: (callerId, workerId, tailLines, allTurns) => {
          const caller = this.registry.getBusCallerOrThrow(callerId);
          return this.getWorkerResult(workerId, tailLines, caller.conversationId, allTurns);
        },
        listWorkers: (callerId) => {
          const caller = this.registry.getBusCallerOrThrow(callerId);
          const workers = this.listWorkers(caller.conversationId, { strict: true });
          return {
            conversation_id: caller.conversationId || null,
            workers: toCompactWorkerSummaries(workers),
          };
        },
        closeWorker: (callerId, workerId) => {
          const caller = this.registry.getBusCallerOrThrow(callerId);
          assertDescendant(caller, this.registry.getOrThrow(workerId, caller.conversationId));
          return this.closeWorker(workerId, caller.conversationId);
        },
      });
      await this.loopbackMcp.start();
    }
    this.started = true;
  }

  async shutdown(): Promise<void> {
    for (const worker of this.registry.workers.values()) {
      this.permissions.dropAll(worker);
      resolveAllWaiters(worker);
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
      Array.from(this.registry.workers.values()).some((worker) => worker.status !== "closed") ||
      this.inbox.hasUndelivered()
    );
  }

  get acpPid(): number | null {
    return this.acp.pid;
  }

  get loopbackMcpUrl(): string | null {
    return this.loopbackMcp?.url ?? null;
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const worker = this.registry.findOpenBySession(sessionId);
    if (!worker) return;

    const update = (params.update ?? params) as Record<string, unknown>;
    applySessionUpdate(worker, update, {
      markPendingSteersApplied: (w) => this.activity.markPendingSteersApplied(w),
      appendEvent: (w, ev) => this.activity.appendEvent(w, ev),
    });
  }

  private async handlePermissionRequest(
    requestId: string | number,
    params: Record<string, unknown>,
  ): Promise<PermissionOutcome> {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const worker = this.registry.findOpenBySession(sessionId);
    if (!worker) {
      return { outcome: { outcome: "cancelled" } };
    }

    return this.permissions.request(worker, requestId, params);
  }

  private async applyOrderedConfig(
    worker: WorkerRecord,
    config: WorkerConfigInput,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const ordered = extractOrderedConfigEntries(config);
    const warnings: string[] = [];

    for (const [key, value] of ordered) {
      if (!this.registry.isActive(worker)) {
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
        if (!this.registry.isActive(worker)) {
          break;
        }
        if (signal?.aborted) {
          throw createSpawnCancelledError(signal);
        }
        if (key === "model") worker.model = value;
        if (key === "thought_level") worker.thoughtLevel = value;
        if (key === "mode") worker.mode = value;
        this.activity.appendEvent(worker, {
          type: "config_updated",
          config_key: key,
          config_value: value,
        });
      } catch (err) {
        if (!this.registry.isActive(worker)) {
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
        this.activity.appendEvent(worker, {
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
    this.registry.remove(worker);
    worker.peerQueue.length = 0;
    worker.inFlightPrompts = 0;
    resolveAllWaiters(worker);
    worker.status = "closed";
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
      const parent = this.registry.getOrThrow(
        rawParentId,
        input.conversation_id !== undefined ? conversationId : undefined,
      );
      assertWorkerOpen(parent);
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
      const currentParent = this.registry.workers.get(parentWorkerId);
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
    const resolvedName = this.registry.uniqueName(conversationId, requestedBaseName);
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

    this.registry.add(worker);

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
      if (this.registry.workers.get(workerId) === worker) {
        this.rollbackSpawnedWorker(worker);
      }
      throw err;
    }
    if (!this.registry.isActive(worker)) {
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

    this.registry.activeWorkerByConversation.set(conversationId, workerId);

    this.turns.prompt(worker, input.prompt, effectivePrompt);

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
    const worker = this.registry.getOrThrow(workerId, conversationId);
    assertWorkerOpen(worker);
    validateWorkerMode(config.mode);
    const warnings = await this.applyOrderedConfig(worker, config);
    return {
      worker: toWorkerSummary(worker, this.inbox.messages),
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
    const worker = this.registry.getOrThrow(workerId, options?.conversationId);
    assertWorkerOpen(worker);
    assertWorkerNotStarting(worker);

    return this.turns.steer(worker, prompt, Boolean(options?.denyPendingAndSteer));
  }

  async interruptWorker(
    workerId: string,
    prompt?: string,
    conversationId?: string,
  ): Promise<{ worker_id: string; status: WorkerStatus; cancelled: boolean; seq: number }> {
    const worker = this.registry.getOrThrow(workerId, conversationId);
    assertWorkerOpen(worker);
    assertWorkerNotStarting(worker);

    return this.turns.interrupt(worker, prompt);
  }

  async followUpWorker(
    workerId: string,
    prompt: string,
    interrupt = false,
    conversationId?: string,
  ): Promise<FollowUpWorkerResult> {
    const worker = this.registry.getOrThrow(workerId, conversationId);
    assertWorkerOpen(worker);
    assertWorkerNotStarting(worker);
    return this.turns.followUp(worker, prompt, interrupt);
  }

  resolvePermission(
    workerId: string,
    requestId: string | number,
    decision: string,
    conversationId?: string,
  ): { worker_id: string; request_id: string | number; decision: string; status: WorkerStatus } {
    const worker = this.registry.getOrThrow(workerId, conversationId);
    const resolvedId = this.permissions.resolve(worker, requestId, decision);
    this.activity.recomputeStatus(worker);
    this.peers.drainQueueIfIdle(worker);
    return {
      worker_id: workerId,
      request_id: resolvedId,
      decision,
      status: worker.status,
    };
  }

  private closeWorkerRecord(worker: WorkerRecord): void {
    this.permissions.dropAll(worker);
    if (worker.inFlightPrompts > 0) {
      this.acp.cancel(worker.sessionId);
    }
    this.loopbackMcp?.unregisterWorker(worker.workerId);
    this.registry.releaseSession(worker);
    worker.peerQueue.length = 0;
    worker.inFlightPrompts = 0;
    resolveAllWaiters(worker);
    this.activity.setStatus(worker, "closed");
    compactClosedWorker(worker);
  }

  async closeWorker(workerId: string, conversationId?: string): Promise<CloseWorkerResult> {
    const worker = this.registry.getOrThrow(workerId, conversationId);
    if (worker.status !== "closed") {
      this.closeWorkerRecord(worker);
      this.registry.retainClosed(worker);
    }
    return { worker_id: workerId, status: worker.status };
  }

  listTrackedConversationIds(): string[] {
    const ids = new Set<string>();
    for (const worker of this.registry.workers.values()) {
      if (worker.conversationId) {
        ids.add(worker.conversationId);
      }
    }
    for (const msg of this.inbox.messages) {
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

    const targets = this.registry.removeConversation(scope);
    if (this.focusConversationId === scope) {
      this.focusConversationId = null;
    }
    const removedMessages = this.inbox.removeConversation(scope);

    for (const worker of targets) {
      this.closeWorkerRecord(worker);
    }

    return {
      conversation_id: scope,
      closed_worker_ids: targets.map((worker) => worker.workerId),
      removed_messages: removedMessages,
    };
  }

  listWorkers(conversationId?: string, options?: { strict?: boolean }): WorkerSummary[] {
    const scope = normalizeConversationId(conversationId);
    const filterStrict = Boolean(options?.strict) || scope.length > 0;
    const all = Array.from(this.registry.workers.values());
    const filtered = filterStrict ? all.filter((w) => w.conversationId === scope) : all;
    return filtered.map((w) => toWorkerSummary(w, this.inbox.messages));
  }

  listConversations(): ConversationSummary[] {
    return buildConversationSummaries(this.registry.workers.values());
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
      workers: this.registry.workers,
      mainInbox: this.inbox.messages,
      waiterDeliveredIds: this.inbox.waiterDeliveredIds,
      activeWorkerByConversation: this.registry.activeWorkerByConversation,
      workerId,
      conversationId,
      focusSeq: this.focusSeq,
      focusConversationId: this.focusConversationId,
    });
  }

  pollEvents(workerId?: string, sinceSeq = 0, conversationId?: string): PollEventsResult {
    return buildPollEventsResult({
      workers: this.registry.workers,
      mainInbox: this.inbox.messages,
      waiterDeliveredIds: this.inbox.waiterDeliveredIds,
      activeWorkerByConversation: this.registry.activeWorkerByConversation,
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
    const worker = this.registry.getOrThrow(workerId, conversationId);
    return buildWorkerResult(
      worker,
      this.inbox.messages,
      tailLines,
      this.inbox.waiterDeliveredIds,
      allTurns,
    );
  }

  handlePostMessage(
    senderWorkerId: string,
    recipient: string,
    body: string,
    options?: { isAutoMention?: boolean; autoMentionHopCount?: number },
  ): Promise<PostMessageResult> {
    return this.peers.post(senderWorkerId, recipient, body, options);
  }

  getMainMessages(clear = false, conversationId?: string): MainInboxMessage[] {
    return this.inbox.read(clear, conversationId);
  }

  ackMainMessages(messageIds: string[], conversationId?: string): AckMainMessagesResult {
    return this.inbox.ack(messageIds, conversationId);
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
          const worker = this.registry.workers.get(id);
          if (!worker) return false;
          if (hasConvFilter && worker.conversationId !== scope) return false;
          if (worker.status === "closed") continue;
          watchedActiveCount += 1;
          if (!isWorkerQuiescent(worker)) return false;
        }
        return watchedActiveCount > 0;
      }

      let watchedActiveCount = 0;
      for (const worker of this.registry.workers.values()) {
        if (hasConvFilter && worker.conversationId !== scope) continue;
        if (worker.status === "closed") continue;
        watchedActiveCount += 1;
        if (!isWorkerQuiescent(worker)) return false;
      }
      return watchedActiveCount > 0;
    };

    for (const worker of this.registry.workers.values()) {
      if (hasConvFilter && worker.conversationId !== scope) continue;
      if (watchIds && !watchIds.has(worker.workerId)) continue;
      if (worker.status === "error") {
        return Promise.resolve({
          reason: "worker_error",
          worker: toWorkerSummary(worker, this.inbox.messages),
          workers: listScoped(),
        });
      }
    }

    if (this.inbox.messages.length > 0) {
      const matching = this.inbox.messages.find(
        (m) =>
          (!hasConvFilter || m.conversation_id === scope) && (!watchIds || watchIds.has(m.sender)),
      );
      if (matching) {
        this.inbox.markDeliveredToWaiter(matching.id);
        return Promise.resolve({
          reason: "main_message",
          message: matching,
          workers: listScoped(),
        });
      }
    }

    if (mode === "any") {
      for (const worker of this.registry.workers.values()) {
        if (hasConvFilter && worker.conversationId !== scope) continue;
        if (watchIds && !watchIds.has(worker.workerId)) continue;
        if (worker.status === "idle") {
          return Promise.resolve({
            reason: "worker_idle",
            worker: toWorkerSummary(worker, this.inbox.messages),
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
        this.inbox.markDeliveredToWaiter(msg.id);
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
