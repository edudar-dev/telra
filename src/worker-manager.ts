import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { AcpClient, pickPermissionOption, type AcpMcpServerHttp } from "./acp-client.ts";
import { LoopbackMcpServer } from "./loopback-mcp.ts";
import {
  extractOrderedConfigEntries,
  normalizeConversationId,
  WorkerError,
  type ConversationSummary,
  type ContextUsage,
  type MainInboxMessage,
  type PendingPermissionSummary,
  type PermissionOption,
  type PollEventsResult,
  type PostMessageResult,
  type SpawnWorkerInput,
  type WorkerConfigInput,
  type WorkerEvent,
  type WorkerResultPayload,
  type WorkerStatus,
  type WorkerSummary,
} from "./types.ts";

interface PendingPermissionInternal {
  requestId: string | number;
  toolCallId?: string;
  title?: string;
  options: PermissionOption[];
  ts: string;
  resolve: (result: {
    outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
  }) => void;
}

export function extractMentionTokens(text: string): string[] {
  if (!text) return [];
  const stripped = text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
  const seen = new Set<string>();
  const tokens: string[] = [];
  const regex = /(?:^|[\s([>])@([A-Za-z0-9][A-Za-z0-9_-]*)(?![A-Za-z0-9_/-])/g;
  for (const match of stripped.matchAll(regex)) {
    const token = match[1];
    if (!token) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(token);
  }
  return tokens;
}

type ResolvedPeerRecipient =
  | { kind: "main" }
  | { kind: "worker"; worker: WorkerRecord }
  | {
      kind: "error";
      code: "recipient_not_found" | "ambiguous_recipient" | "recipient_closed";
      candidates?: Array<{ worker_id: string; name: string }>;
    };

interface QueuedPeerMessage {
  sender: string;
  body: string;
  ts: string;
  autoMentionHopCount?: number;
}

interface WorkerRecord {
  workerId: string;
  conversationId: string;
  name: string;
  cwd: string;
  sessionId: string;
  model: string;
  thoughtLevel: string;
  mode: string;
  status: WorkerStatus;
  inFlightPrompts: number;
  nextSeq: number;
  events: WorkerEvent[];
  pendingSteerSeqs: number[];
  pendingPermissions: Map<string, PendingPermissionInternal>;
  toolStates: Map<string, { title: string; status: string }>;
  modifiedFiles: Set<string>;
  assistantChunks: string[];
  currentTurnText: string;
  messagedRecipientsThisTurn: Set<string>;
  autoMentionHopCount: number;
  peerQueue: QueuedPeerMessage[];
  contextUsage?: ContextUsage;
  warnings: string[];
  error?: string;
  createdAt: string;
  updatedAt: string;
  promptSettleWaiters: Array<() => void>;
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
  cancelSettleTimeoutMs?: number;
}

export class WorkerManager extends EventEmitter {
  private options: WorkerManagerOptions;
  private acp: AcpClient;
  private loopbackMcp: LoopbackMcpServer | null = null;
  private workers = new Map<string, WorkerRecord>();
  private sessionToWorker = new Map<string, string>();
  private mainInbox: MainInboxMessage[] = [];
  private activeWorkerByConversation = new Map<string, string>();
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
      onSessionUpdate: (params) => this.handleSessionUpdate(params),
      onPermissionRequest: (id, params) => this.handlePermissionRequest(id, params),
      onStderr: (line) => {
        if (process.env.TETHER_DEBUG === "1") {
          process.stderr.write(`[acp] ${line}\n`);
        }
      },
      onExit: (code, signal) => {
        for (const worker of this.workers.values()) {
          if (worker.status !== "closed" && worker.status !== "idle") {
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
      this.loopbackMcp = new LoopbackMcpServer((senderId, recipient, body) =>
        this.handlePostMessage(senderId, recipient, body),
      );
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

  private appendEvent(worker: WorkerRecord, event: Omit<WorkerEvent, "seq" | "ts">): WorkerEvent {
    const full: WorkerEvent = {
      seq: worker.nextSeq++,
      ts: new Date().toISOString(),
      ...event,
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
      this.emit("worker_status", worker.workerId, status, this.toSummary(worker));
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

  private toSummary(worker: WorkerRecord): WorkerSummary {
    const unreadMain = this.mainInbox.filter(
      (m) => m.sender === worker.workerId && m.conversation_id === worker.conversationId,
    ).length;
    return {
      worker_id: worker.workerId,
      conversation_id: worker.conversationId,
      name: worker.name,
      cwd: worker.cwd,
      session_id: worker.sessionId,
      model: worker.model,
      thought_level: worker.thoughtLevel,
      mode: worker.mode,
      status: worker.status,
      in_flight_prompts: worker.inFlightPrompts,
      pending_permissions: worker.pendingPermissions.size,
      last_seq: worker.nextSeq - 1,
      unread_main_messages: unreadMain,
      ...(worker.contextUsage ? { context_usage: { ...worker.contextUsage } } : {}),
      warnings: [...worker.warnings],
      ...(worker.error ? { error: worker.error } : {}),
      created_at: worker.createdAt,
      updated_at: worker.updatedAt,
    };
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
    if (!worker) return;

    const update = (params.update ?? params) as Record<string, unknown>;
    const updateType = String(update.sessionUpdate ?? update.type ?? "");

    if (updateType === "usage_update") {
      const used = update.used;
      const size = update.size;
      if (
        typeof used === "number" &&
        Number.isFinite(used) &&
        used >= 0 &&
        typeof size === "number" &&
        Number.isFinite(size) &&
        size >= 1
      ) {
        worker.contextUsage = {
          used: Math.floor(used),
          size: Math.floor(size),
        };
        worker.updatedAt = new Date().toISOString();
      }
      return;
    }

    if (updateType === "agent_message_chunk") {
      this.markPendingSteersApplied(worker);
      const content = update.content as { type?: string; text?: string } | undefined;
      const text = typeof content?.text === "string" ? content.text : String(update.text ?? "");
      if (text) {
        worker.currentTurnText += text;
        this.appendEvent(worker, { type: "assistant_chunk", text });
      }
      return;
    }

    if (updateType === "agent_thought_chunk") {
      this.markPendingSteersApplied(worker);
      const content = update.content as { type?: string; text?: string } | undefined;
      const text = typeof content?.text === "string" ? content.text : String(update.text ?? "");
      if (text) {
        this.appendEvent(worker, { type: "thought_chunk", text });
      }
      return;
    }

    if (updateType === "tool_call" || updateType === "tool_call_update") {
      this.markPendingSteersApplied(worker);
      const toolCallId = String(update.toolCallId ?? update.id ?? "");
      const title = String(update.title ?? update.name ?? toolCallId);
      const status = String(update.status ?? "in_progress");
      const kind = typeof update.kind === "string" ? update.kind : undefined;
      if (toolCallId) {
        worker.toolStates.set(toolCallId, { title, status });
      }
      this.appendEvent(worker, {
        type: updateType,
        tool_call_id: toolCallId,
        title,
        status,
        kind,
        raw_input: update.rawInput ?? update.input,
        raw_output: update.rawOutput ?? update.output,
      });

      const contents = Array.isArray(update.content) ? update.content : [];
      for (const item of contents) {
        if (item && typeof item === "object" && (item as Record<string, unknown>).type === "diff") {
          const d = item as Record<string, unknown>;
          const diffPath = typeof d.path === "string" ? d.path : "";
          if (diffPath) worker.modifiedFiles.add(diffPath);
          this.appendEvent(worker, {
            type: "diff",
            tool_call_id: toolCallId,
            path: diffPath,
            old_text: typeof d.oldText === "string" ? d.oldText : undefined,
            new_text: typeof d.newText === "string" ? d.newText : undefined,
          });
        }
      }
      return;
    }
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
    const title = typeof toolCall.title === "string" ? toolCall.title : "Permission requested";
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

  private async applyOrderedConfig(
    worker: WorkerRecord,
    config: WorkerConfigInput,
  ): Promise<string[]> {
    const ordered = extractOrderedConfigEntries(config);
    const warnings: string[] = [];

    for (const [key, value] of ordered) {
      try {
        await this.acp.setConfigOption({
          sessionId: worker.sessionId,
          configId: key,
          value,
        });
        if (key === "model") worker.model = value;
        if (key === "thought_level") worker.thoughtLevel = value;
        if (key === "mode") worker.mode = value;
        this.appendEvent(worker, {
          type: "config_updated",
          config_key: key,
          config_value: value,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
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

  private formatPeerSender(senderWorkerId: string): string {
    const sender = this.workers.get(senderWorkerId);
    if (!sender?.name || sender.name === sender.workerId) {
      return senderWorkerId;
    }
    return `${sender.name} (${sender.workerId})`;
  }

  private resolvePeerRecipient(
    rawRecipient: string,
    conversationId: string,
  ): ResolvedPeerRecipient {
    const cleaned = rawRecipient.trim().replace(/^@/, "").trim();
    if (!cleaned) {
      return { kind: "error", code: "recipient_not_found" };
    }
    if (cleaned.toLowerCase() === "main") {
      return { kind: "main" };
    }

    const byId = this.workers.get(cleaned);
    if (byId && byId.conversationId === conversationId) {
      if (byId.status === "closed") {
        return { kind: "error", code: "recipient_closed" };
      }
      return { kind: "worker", worker: byId };
    }

    const scoped = Array.from(this.workers.values()).filter(
      (w) => w.conversationId === conversationId,
    );
    const active = scoped.filter((w) => w.status !== "closed");

    const exactMatches = active.filter((w) => w.name === cleaned);
    if (exactMatches.length === 1 && exactMatches[0]) {
      return { kind: "worker", worker: exactMatches[0] };
    }
    if (exactMatches.length > 1) {
      return {
        kind: "error",
        code: "ambiguous_recipient",
        candidates: exactMatches.map((w) => ({ worker_id: w.workerId, name: w.name })),
      };
    }

    const lower = cleaned.toLowerCase();
    const ciMatches = active.filter((w) => w.name.toLowerCase() === lower);
    if (ciMatches.length === 1 && ciMatches[0]) {
      return { kind: "worker", worker: ciMatches[0] };
    }
    if (ciMatches.length > 1) {
      return {
        kind: "error",
        code: "ambiguous_recipient",
        candidates: ciMatches.map((w) => ({ worker_id: w.workerId, name: w.name })),
      };
    }

    const closedMatch = scoped.some((w) => w.status === "closed" && w.name.toLowerCase() === lower);
    if (closedMatch) {
      return { kind: "error", code: "recipient_closed" };
    }

    return { kind: "error", code: "recipient_not_found" };
  }

  private dispatchAutoMentionsIfAny(
    worker: WorkerRecord,
    turnText: string,
    messagedThisTurn: Set<string>,
  ): void {
    if (this.options.enableAutoMentionHandoff === false) return;
    if (worker.status === "closed") return;
    const tokens = extractMentionTokens(turnText);
    if (tokens.length === 0) return;

    const maxHops = this.options.maxAutoMentionHops ?? 6;
    const body = turnText.trim();
    if (!body) return;

    for (const token of tokens) {
      const resolved = this.resolvePeerRecipient(token, worker.conversationId);
      if (resolved.kind === "error") {
        if (resolved.code === "ambiguous_recipient") {
          const candidates = (resolved.candidates ?? []).map((c) => c.worker_id).join(", ");
          const warn = `Auto-mention "@${token}" is ambiguous (${candidates}); skipped handoff.`;
          worker.warnings.push(warn);
          this.appendEvent(worker, { type: "warning", text: warn });
        }
        continue;
      }

      if (resolved.kind === "worker" && resolved.worker.workerId === worker.workerId) {
        continue;
      }

      const canonicalId = resolved.kind === "main" ? "main" : resolved.worker.workerId;
      if (messagedThisTurn.has(canonicalId)) {
        continue;
      }

      if (worker.autoMentionHopCount >= maxHops) {
        const targetLabel = resolved.kind === "main" ? "main" : resolved.worker.name;
        const warn = `Auto-mention hop limit (${maxHops}) reached; skipped handoff to @${targetLabel}.`;
        worker.warnings.push(warn);
        this.appendEvent(worker, { type: "warning", text: warn });
        break;
      }

      messagedThisTurn.add(canonicalId);
      void this.handlePostMessage(worker.workerId, canonicalId, body, {
        isAutoMention: true,
        autoMentionHopCount: worker.autoMentionHopCount + 1,
      });
    }
  }

  private dispatchPrompt(
    worker: WorkerRecord,
    text: string,
    promptId: string,
    options?: { isPeerDelivery?: boolean; autoMentionHopCount?: number },
  ): void {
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
          if (stopReason !== "cancelled" && worker.status !== "closed") {
            this.dispatchAutoMentionsIfAny(worker, completedTurnText, messagedThisTurn);
          }
          this.drainPeerQueueIfIdle(worker);
        }
        this.recomputeStatus(worker);
        this.emit("prompt_settled", worker.workerId, promptId, stopReason, worker.inFlightPrompts);
      })
      .catch((err: unknown) => {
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
        }
        this.recomputeStatus(worker);
      });
  }

  private drainPeerQueueIfIdle(worker: WorkerRecord): void {
    if (
      worker.status === "closed" ||
      worker.inFlightPrompts > 0 ||
      worker.pendingPermissions.size > 0 ||
      worker.peerQueue.length === 0
    ) {
      return;
    }
    const next = worker.peerQueue.shift();
    if (!next) return;
    const promptId = `peer-${crypto.randomUUID().slice(0, 8)}`;
    const text = `[Message from ${this.formatPeerSender(next.sender)}]\n${next.body}`;
    this.appendEvent(worker, {
      type: "peer_message",
      sender: next.sender,
      recipient: worker.workerId,
      text: next.body,
      status: "delivered",
    });
    this.dispatchPrompt(worker, text, promptId, {
      isPeerDelivery: true,
      autoMentionHopCount: next.autoMentionHopCount,
    });
  }

  async spawnWorker(input: SpawnWorkerInput): Promise<{
    worker_id: string;
    conversation_id: string;
    status: WorkerStatus;
    warnings: string[];
  }> {
    await this.start();
    await this.acp.ensureStarted();

    const workerId = `w-${crypto.randomUUID().slice(0, 8)}`;
    const conversationId = normalizeConversationId(input.conversation_id);
    const cwd = input.cwd?.trim() || process.cwd();
    const mcpServers: AcpMcpServerHttp[] = [];
    if (this.loopbackMcp) {
      const token = this.loopbackMcp.registerWorker(workerId);
      mcpServers.push({
        type: "http",
        name: "tether_bus",
        url: this.loopbackMcp.url,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }],
      });
    }

    const sessionRes = await this.acp.newSession({ cwd, mcpServers });
    const sessionId = sessionRes.sessionId;
    if (!sessionId) {
      throw new Error("ACP session/new did not return sessionId");
    }

    const now = new Date().toISOString();
    const worker: WorkerRecord = {
      workerId,
      conversationId,
      name: input.name?.trim() || workerId,
      cwd,
      sessionId,
      model: "",
      thoughtLevel: "",
      mode: "auto",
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
    this.activeWorkerByConversation.set(conversationId, workerId);

    // Strict ordering: model -> thought_level -> mode
    const warnings = await this.applyOrderedConfig(worker, {
      model: input.model,
      thought_level: input.thought_level,
      mode: input.mode ?? "auto",
    });

    const promptId = `p-${crypto.randomUUID().slice(0, 8)}`;
    this.appendEvent(worker, {
      type: "user_prompt",
      prompt_id: promptId,
      text: input.prompt,
    });
    this.dispatchPrompt(worker, input.prompt, promptId);

    return {
      worker_id: workerId,
      conversation_id: conversationId,
      status: worker.status,
      warnings,
    };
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

  async setWorkerConfig(
    workerId: string,
    config: WorkerConfigInput,
    conversationId?: string,
  ): Promise<{ worker: WorkerSummary; warnings: string[] }> {
    const worker = this.getWorkerOrThrow(workerId, conversationId);
    this.assertWorkerOpen(worker);
    const warnings = await this.applyOrderedConfig(worker, config);
    return {
      worker: this.toSummary(worker),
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
          status: "denied",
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
  ): Promise<{
    worker_id: string;
    status: WorkerStatus;
    mode: "interrupt" | "steer" | "prompt";
    seq: number;
  }> {
    if (interrupt) {
      const res = await this.interruptWorker(workerId, prompt, conversationId);
      return { worker_id: res.worker_id, status: res.status, mode: "interrupt", seq: res.seq };
    }
    const worker = this.getWorkerOrThrow(workerId, conversationId);
    if (worker.status === "closed") {
      throw new WorkerError("WORKER_CLOSED", `Worker is closed: ${workerId}`, undefined, 409);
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

  async closeWorker(
    workerId: string,
    conversationId?: string,
  ): Promise<{ worker_id: string; status: WorkerStatus }> {
    const worker = this.getWorkerOrThrow(workerId, conversationId);
    for (const [key, perm] of Array.from(worker.pendingPermissions.entries())) {
      worker.pendingPermissions.delete(key);
      perm.resolve({ outcome: { outcome: "cancelled" } });
    }
    if (worker.inFlightPrompts > 0) {
      this.acp.cancel(worker.sessionId);
    }
    this.loopbackMcp?.unregisterWorker(workerId);
    worker.inFlightPrompts = 0;
    this.resolveAllWaiters(worker);
    this.setWorkerStatus(worker, "closed");
    return { worker_id: workerId, status: worker.status };
  }

  listWorkers(conversationId?: string, options?: { strict?: boolean }): WorkerSummary[] {
    const scope = normalizeConversationId(conversationId);
    const filterStrict = Boolean(options?.strict) || scope.length > 0;
    const all = Array.from(this.workers.values());
    const filtered = filterStrict ? all.filter((w) => w.conversationId === scope) : all;
    return filtered.map((w) => this.toSummary(w));
  }

  listConversations(): ConversationSummary[] {
    const grouped = new Map<string, WorkerRecord[]>();
    for (const worker of this.workers.values()) {
      if (!worker.conversationId || worker.status === "closed") continue;
      const list = grouped.get(worker.conversationId);
      if (list) {
        list.push(worker);
      } else {
        grouped.set(worker.conversationId, [worker]);
      }
    }

    const activeStatuses = new Set<WorkerStatus>([
      "starting",
      "running",
      "steering",
      "needs_permission",
    ]);

    const summaries: ConversationSummary[] = [];
    for (const [conversationId, workers] of grouped.entries()) {
      let activeCount = 0;
      let pendingPermissions = 0;
      let lastActivityAt = "";
      const workerNames: string[] = [];

      for (const w of workers) {
        if (activeStatuses.has(w.status)) activeCount += 1;
        pendingPermissions += w.pendingPermissions.size;
        workerNames.push(w.name);
        if (w.updatedAt > lastActivityAt) {
          lastActivityAt = w.updatedAt;
        }
      }

      summaries.push({
        conversation_id: conversationId,
        worker_count: workers.length,
        active_count: activeCount,
        pending_permissions: pendingPermissions,
        worker_names: workerNames,
        last_activity_at: lastActivityAt,
      });
    }

    summaries.sort(
      (a, b) =>
        b.last_activity_at.localeCompare(a.last_activity_at) ||
        a.conversation_id.localeCompare(b.conversation_id),
    );
    return summaries;
  }

  pollEvents(workerId?: string, sinceSeq = 0, conversationId?: string): PollEventsResult {
    const scope = normalizeConversationId(conversationId);
    const availableConversations = scope ? undefined : this.listConversations();
    const workers = this.listWorkers(scope, { strict: true });
    const scopedMessages = this.mainInbox.filter((m) => m.conversation_id === scope);
    const requested = workerId ? this.workers.get(workerId) : undefined;
    const rememberedId = this.activeWorkerByConversation.get(scope);
    const remembered = rememberedId ? this.workers.get(rememberedId) : undefined;

    const chosenId =
      requested && requested.conversationId === scope
        ? requested.workerId
        : remembered && remembered.conversationId === scope
          ? remembered.workerId
          : (workers[0]?.worker_id ?? null);

    if (!chosenId) {
      return {
        conversation_id: scope || null,
        workers,
        active_worker_id: null,
        events: [],
        pending_permissions: [],
        next_seq: 0,
        main_messages: scopedMessages,
        ...(availableConversations ? { available_conversations: availableConversations } : {}),
      };
    }

    const worker = this.workers.get(chosenId);
    if (!worker) {
      return {
        conversation_id: scope || null,
        workers,
        active_worker_id: null,
        events: [],
        pending_permissions: [],
        next_seq: 0,
        main_messages: scopedMessages,
        ...(availableConversations ? { available_conversations: availableConversations } : {}),
      };
    }
    this.activeWorkerByConversation.set(scope, chosenId);
    const effectiveSinceSeq = workerId && chosenId === workerId ? sinceSeq : 0;
    const events = worker.events.filter((e) => e.seq > effectiveSinceSeq);
    const pendingPermissions: PendingPermissionSummary[] = Array.from(
      worker.pendingPermissions.values(),
    ).map((p) => ({
      request_id: p.requestId,
      tool_call_id: p.toolCallId,
      title: p.title,
      options: p.options,
      ts: p.ts,
    }));

    return {
      conversation_id: scope || null,
      workers,
      active_worker_id: chosenId,
      events,
      pending_permissions: pendingPermissions,
      next_seq: worker.nextSeq - 1,
      main_messages: scopedMessages,
      ...(availableConversations ? { available_conversations: availableConversations } : {}),
    };
  }

  getWorkerResult(
    workerId: string,
    tailLines?: number,
    conversationId?: string,
  ): WorkerResultPayload {
    const worker = this.getWorkerOrThrow(workerId, conversationId);
    const combined =
      worker.currentTurnText.trim().length > 0
        ? [...worker.assistantChunks, worker.currentTurnText].join("\n\n")
        : worker.assistantChunks.join("\n\n");

    let finalMessage = combined;
    if (typeof tailLines === "number" && tailLines > 0) {
      const lines = combined.split("\n");
      if (lines.length > tailLines) {
        finalMessage = lines.slice(lines.length - tailLines).join("\n");
      }
    }

    const toolSummary = Array.from(worker.toolStates.entries()).map(([id, state]) => ({
      tool_call_id: id,
      title: state.title,
      status: state.status,
    }));

    return {
      worker_id: worker.workerId,
      conversation_id: worker.conversationId,
      name: worker.name,
      status: worker.status,
      model: worker.model,
      thought_level: worker.thoughtLevel,
      mode: worker.mode,
      final_message: finalMessage,
      modified_files: Array.from(worker.modifiedFiles),
      tool_summary: toolSummary,
      warnings: [...worker.warnings],
      ...(worker.error ? { error: worker.error } : {}),
      last_seq: worker.nextSeq - 1,
      main_messages: this.mainInbox.filter(
        (m) => m.sender === worker.workerId && m.conversation_id === worker.conversationId,
      ),
    };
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
    const resolved = this.resolvePeerRecipient(recipient, senderConv);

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

    if (
      target.inFlightPrompts === 0 &&
      target.pendingPermissions.size === 0 &&
      target.status !== "closed"
    ) {
      const promptId = `peer-${messageId}`;
      this.appendEvent(target, {
        type: "peer_message",
        sender: senderWorkerId,
        recipient: target.workerId,
        text: body,
        status: "delivered",
      });
      this.dispatchPrompt(
        target,
        `[Message from ${this.formatPeerSender(senderWorkerId)}]\n${body}`,
        promptId,
        {
          isPeerDelivery: true,
          autoMentionHopCount: options?.autoMentionHopCount,
        },
      );
      return {
        ok: true,
        delivered: "immediate",
        message_id: messageId,
        resolved_worker_id: target.workerId,
        resolved_name: target.name,
      };
    }

    target.peerQueue.push({
      sender: senderWorkerId,
      body,
      ts,
      autoMentionHopCount: options?.autoMentionHopCount,
    });
    this.appendEvent(target, {
      type: "peer_message",
      sender: senderWorkerId,
      recipient: target.workerId,
      text: body,
      status: "queued",
    });
    return {
      ok: true,
      delivered: "queued",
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
        this.mainInbox = this.mainInbox.filter((m) => m.conversation_id !== scope);
      }
      return matching;
    }
    const msgs = [...this.mainInbox];
    if (clear) {
      this.mainInbox = [];
    }
    return msgs;
  }

  waitForEvent(options?: {
    ids?: string[];
    timeoutSec?: number;
    conversationId?: string;
  }): Promise<{
    reason: "worker_idle" | "worker_error" | "main_message" | "timeout";
    worker?: WorkerSummary;
    message?: MainInboxMessage;
    workers: WorkerSummary[];
  }> {
    const watchIds = options?.ids?.length ? new Set(options.ids) : null;
    const scope = normalizeConversationId(options?.conversationId);
    const hasConvFilter = scope.length > 0;
    const timeoutMs = Math.max(100, (options?.timeoutSec ?? 60) * 1000);
    const listScoped = () =>
      hasConvFilter ? this.listWorkers(scope, { strict: true }) : this.listWorkers();

    // Immediate check: already idle watched worker or existing main message?
    for (const worker of this.workers.values()) {
      if (hasConvFilter && worker.conversationId !== scope) continue;
      if (watchIds && !watchIds.has(worker.workerId)) continue;
      if (worker.status === "idle") {
        return Promise.resolve({
          reason: "worker_idle",
          worker: this.toSummary(worker),
          workers: listScoped(),
        });
      }
      if (worker.status === "error") {
        return Promise.resolve({
          reason: "worker_error",
          worker: this.toSummary(worker),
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
        return Promise.resolve({
          reason: "main_message",
          message: matching,
          workers: listScoped(),
        });
      }
    }

    return new Promise((resolve) => {
      let done = false;

      const cleanup = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.off("worker_status", onStatus);
        this.off("main_message", onMainMessage);
      };

      const onStatus = (workerId: string, status: WorkerStatus, summary: WorkerSummary) => {
        if (hasConvFilter && summary.conversation_id !== scope) return;
        if (watchIds && !watchIds.has(workerId)) return;
        if (status === "idle") {
          cleanup();
          resolve({ reason: "worker_idle", worker: summary, workers: listScoped() });
        } else if (status === "error") {
          cleanup();
          resolve({ reason: "worker_error", worker: summary, workers: listScoped() });
        }
      };

      const onMainMessage = (msg: MainInboxMessage) => {
        if (hasConvFilter && msg.conversation_id !== scope) return;
        if (watchIds && !watchIds.has(msg.sender)) return;
        cleanup();
        resolve({ reason: "main_message", message: msg, workers: listScoped() });
      };

      const timer = setTimeout(() => {
        cleanup();
        resolve({ reason: "timeout", workers: listScoped() });
      }, timeoutMs);

      this.on("worker_status", onStatus);
      this.on("main_message", onMainMessage);
    });
  }
}
