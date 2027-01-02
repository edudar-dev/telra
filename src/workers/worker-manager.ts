import { EventEmitter } from "node:events";
import { AcpClient } from "../acp/acp-client.ts";
import { createBusHandlers } from "../bus/bus-handlers.ts";
import { recordMcpCall, correlateApproval } from "../acp/codex-approval.ts";
import { busToolOfPermission } from "../bus/bus-permission.ts";
import { LoopbackMcpServer } from "../bus/loopback-mcp.ts";
import { MainInbox } from "./main-inbox.ts";
import { PeerMessages } from "./peer-messages.ts";
import { PendingPermissions, type PermissionOutcome } from "./pending-permissions.ts";
import { SessionResume } from "./session-resume.ts";
import { applySessionUpdate } from "./session-updates.ts";
import { planSpawn } from "./spawn-plan.ts";
import {
  normalizeConversationId,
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
  type WorkerConfigInput,
  type WorkerResultPayload,
  type WorkerStatus,
  type WorkerSummary,
} from "../types.ts";
import { WorkerActivity } from "./worker-activity.ts";
import { WorkerPersistence } from "./worker-persistence.ts";
import { applyOrderedConfig, validateWorkerMode } from "./worker-config.ts";
import { extractMentionTokens } from "./worker-mentions.ts";
import type { WorkerRecord } from "./worker-record.ts";
import {
  assertWorkerNotStarting,
  assertWorkerOpen,
  compactClosedWorker,
  WorkerRegistry,
} from "./worker-registry.ts";
import type { WorkerStore } from "./worker-store.ts";
import { runSpawn } from "./worker-spawn.ts";
import { resolveAllWaiters, WorkerTurns } from "./worker-turns.ts";
import {
  buildConversationSummaries,
  buildPaneSummaryResult,
  buildPollEventsResult,
  buildWorkerResult,
  toWorkerSummary,
} from "./worker-views.ts";
import { waitForWorkerEvent, type WaitOptions, type WaitResult } from "./worker-wait.ts";

export { extractMentionTokens };

/** A starting worker is not saved yet, and a restart ends the other two unfinished. */
function isBusy(worker: WorkerRecord): boolean {
  return (
    worker.status === "starting" || worker.inFlightPrompts > 0 || worker.pendingPermissions.size > 0
  );
}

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
  /** Keeps open workers for the next daemon; without one they live only in memory. */
  store?: WorkerStore;
  saveDelayMs?: number;
}

export class WorkerManager extends EventEmitter {
  private options: WorkerManagerOptions;
  private acp: AcpClient;
  private loopbackMcp: LoopbackMcpServer | null = null;
  private registry: WorkerRegistry;
  private inbox = new MainInbox(() => this.persistence?.mainInboxChanged());
  private persistence: WorkerPersistence | null = null;
  private activity: WorkerActivity;
  private permissions: PendingPermissions;
  private turns: WorkerTurns;
  private peers: PeerMessages;
  private sessions: SessionResume;
  private focusSeq = 0;
  private focusConversationId: string | null = null;
  /** Shared by concurrent `start` callers; null while stopped or after a failed startup. */
  private startup: Promise<void> | null = null;
  private shuttingDown = false;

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
          // Its session went with the process, so the next turn has to resume it.
          worker.detached = true;
          worker.mcpCalls.clear();
          this.permissions.cancelAll(worker);
          if (worker.status !== "idle") {
            worker.error = `ACP process exited (code=${code}, signal=${signal})`;
            this.activity.setStatus(worker, "error");
          }
        }
      },
    });
    this.activity = new WorkerActivity({
      eventAppended: (workerId, event) => {
        this.persistence?.workerChanged(workerId);
        this.emit("worker_event", workerId, event);
      },
      statusChanged: (worker, status) => {
        this.emit(
          "worker_status",
          worker.workerId,
          status,
          toWorkerSummary(worker, this.inbox.messages),
        );
        if (status === "needs_permission") this.emitPermissionNeeded(worker);
      },
    });
    if (options.store) {
      this.persistence = new WorkerPersistence({
        store: options.store,
        registry: this.registry,
        inbox: this.inbox,
        saveDelayMs: options.saveDelayMs,
      });
    }
    this.permissions = new PendingPermissions(this.activity);
    this.sessions = new SessionResume({
      acp: this.acp,
      registry: this.registry,
      activity: this.activity,
      loopbackMcp: () => this.loopbackMcp,
    });
    this.turns = new WorkerTurns({
      resume: (worker) => this.sessions.resume(worker),
      acp: this.acp,
      registry: this.registry,
      activity: this.activity,
      permissions: this.permissions,
      cancelSettleTimeoutMs: options.cancelSettleTimeoutMs,
      report: {
        turnCompleted: (worker, turn) => this.peers.turnCompleted(worker, turn),
        turnFailed: (worker) => this.peers.notifyParentOfFinishedTurn(worker),
        turnCancelled: (worker) => this.emit("worker_cancelled", worker.workerId),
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

  start(): Promise<void> {
    if (!this.startup) {
      this.shuttingDown = false;
      this.startup = this.restoreAndListen().catch((error: unknown) => {
        this.startup = null;
        throw error;
      });
    }
    return this.startup;
  }

  private async restoreAndListen(): Promise<void> {
    this.persistence?.restore({
      activity: this.activity,
      permissions: this.permissions,
      peers: this.peers,
    });
    await this.startLoopbackMcp();
  }

  private async startLoopbackMcp(): Promise<void> {
    if (this.options.enableLoopbackMcp === false) return;
    const server = new LoopbackMcpServer(createBusHandlers(this.registry, this));
    await server.start();
    this.loopbackMcp = server;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.emit("shutdown");
    // A server still starting would otherwise be left listening. A failure is for the
    // `start` callers to report.
    await this.startup?.catch(() => {});
    // Before anything below ends turns: the next daemon must see them as they were.
    this.persistence?.stop();
    for (const worker of this.registry.workers.values()) {
      this.permissions.dropAll(worker);
      resolveAllWaiters(worker);
    }
    await this.acp.close();
    if (this.loopbackMcp) {
      await this.loopbackMcp.close();
      this.loopbackMcp = null;
    }
    this.startup = null;
  }

  /**
   * Whether exiting now would cut off a turn or a permission request, leave a message to
   * `main` unread, or lose a worker that is not saved.
   */
  holdsUnfinishedWork(): boolean {
    // Without a saved copy to restore, an idle worker would be gone too.
    const restorable = this.persistence !== null && !this.persistence.failing;
    return (
      Array.from(this.registry.workers.values()).some(
        (worker) => worker.status !== "closed" && (!restorable || isBusy(worker)),
      ) || this.inbox.hasUndelivered()
    );
  }

  get acpPid(): number | null {
    return this.acp.pid;
  }

  get loopbackMcpUrl(): string | null {
    return this.loopbackMcp?.url ?? null;
  }

  /** Announces the request a worker began waiting on, not those that queue behind it. */
  private emitPermissionNeeded(worker: WorkerRecord): void {
    const [first] = worker.pendingPermissions.values();
    if (!first) return;
    this.emit("permission_needed", {
      workerName: worker.name,
      requestTitle: first.title ?? "",
    });
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const worker = this.registry.findOpenBySession(sessionId);
    if (!worker) return;

    const update = (params.update ?? params) as Record<string, unknown>;
    recordMcpCall(worker, update);
    if (update.sessionUpdate === "config_option_update")
      this.persistence?.workerChanged(worker.workerId);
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

    const request = correlateApproval(worker, params);
    // telra_bus enforces what each worker may do itself, so asking the user adds nothing.
    const busTool = worker.busServerName
      ? busToolOfPermission(request, worker.busServerName)
      : undefined;
    const approval = busTool
      ? this.permissions.approve(worker, requestId, request, `telra_bus/${busTool}`)
      : undefined;
    return (
      approval ??
      this.permissions.approveByRule(worker, requestId, request) ??
      this.permissions.request(worker, requestId, request)
    );
  }

  async spawnWorker(
    input: SpawnWorkerInput,
    options?: { signal?: AbortSignal },
  ): Promise<SpawnWorkerResult> {
    const plan = planSpawn(
      {
        registry: this.registry,
        maxSpawnDepth: this.options.maxSpawnDepth,
        agentsDir: this.options.agentsDir,
      },
      input,
    );
    return runSpawn(
      {
        acp: this.acp,
        registry: this.registry,
        activity: this.activity,
        turns: this.turns,
        start: () => this.start(),
        loopbackMcp: () => this.loopbackMcp,
      },
      plan,
      input,
      options?.signal,
    );
  }

  async setWorkerConfig(
    workerId: string,
    config: WorkerConfigInput,
    conversationId?: string,
  ): Promise<{ worker: WorkerSummary; warnings: string[] }> {
    const worker = this.registry.getOrThrow(workerId, conversationId);
    assertWorkerOpen(worker);
    // Spawn is still applying its own options and would overwrite these.
    assertWorkerNotStarting(worker);
    validateWorkerMode(config.mode);
    if (worker.detached) await this.sessions.resume(worker);
    const warnings = await applyOrderedConfig(
      { acp: this.acp, registry: this.registry, activity: this.activity },
      worker,
      config,
    );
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
    return this.afterAnswer(worker, resolvedId, decision);
  }

  /** Answers `allow_worker`: allows the request and what it covers for the worker's life. */
  allowForWorker(
    workerId: string,
    requestId: string | number,
    options: { editedCommand?: string; conversationId?: string } = {},
  ): { worker_id: string; request_id: string | number; decision: string; status: WorkerStatus } {
    const worker = this.registry.getOrThrow(workerId, options.conversationId);
    const resolvedId = this.permissions.allowForWorker(worker, requestId, options.editedCommand);
    return this.afterAnswer(worker, resolvedId, "allow_worker");
  }

  private afterAnswer(worker: WorkerRecord, requestId: string | number, decision: string) {
    this.activity.recomputeStatus(worker);
    this.peers.drainQueueIfIdle(worker);
    return {
      worker_id: worker.workerId,
      request_id: requestId,
      decision,
      status: worker.status,
    };
  }

  private closeWorkerRecord(worker: WorkerRecord): void {
    this.permissions.dropAll(worker);
    worker.permissionRules = [];
    if (worker.inFlightPrompts > 0) {
      this.acp.cancel(worker.sessionId);
    }
    if (!worker.detached) this.acp.closeSession(worker.sessionId);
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

  waitForEvent(options?: WaitOptions): Promise<WaitResult> {
    // A wait begun during shutdown would outlive the event that ends the others.
    const waitOptions = this.shuttingDown ? { ...options, signal: AbortSignal.abort() } : options;
    return waitForWorkerEvent(
      {
        registry: this.registry,
        inbox: this.inbox,
        events: this,
        listWorkers: (conversationId, listOptions) => this.listWorkers(conversationId, listOptions),
      },
      waitOptions,
    );
  }
}
