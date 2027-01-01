import { jsonByteLength, sliceEventsPage, sliceMessagesPage } from "./event-limits.ts";
import {
  MAX_POLL_EVENTS_BYTES,
  MAX_POLL_MESSAGES_BYTES,
  MAX_TOOL_RESULT_BYTES,
  normalizeConversationId,
  type CompactWorkerSummary,
  type ConversationSummary,
  type MainInboxMessage,
  type PaneSummaryResult,
  type PendingPermissionSummary,
  type PollEventsResult,
  type WorkerResultPayload,
  type WorkerStatus,
  type WorkerSummary,
} from "../types.ts";
import type { WorkerRecord } from "./worker-record.ts";

// Headroom reserved for MCP `content` text, `diagnostics`, and JSON-RPC framing.
const POLL_RESPONSE_HEADROOM_BYTES = 2048;

export function toCompactWorkerSummaries(workers: WorkerSummary[]): CompactWorkerSummary[] {
  return workers.map((w) => ({
    worker_id: w.worker_id,
    conversation_id: w.conversation_id,
    ...(w.parent_worker_id ? { parent_worker_id: w.parent_worker_id } : {}),
    depth: w.depth,
    name: w.name,
    model: w.model,
    thought_level: w.thought_level,
    mode: w.mode,
    status: w.status,
    pending_permissions: w.pending_permissions,
    last_seq: w.last_seq,
  }));
}

export function toWorkerSummary(
  worker: WorkerRecord,
  mainInbox: readonly MainInboxMessage[],
): WorkerSummary {
  const unreadMain = mainInbox.filter(
    (m) => m.sender === worker.workerId && m.conversation_id === worker.conversationId,
  ).length;
  return {
    worker_id: worker.workerId,
    conversation_id: worker.conversationId,
    ...(worker.parentWorkerId ? { parent_worker_id: worker.parentWorkerId } : {}),
    depth: worker.depth,
    name: worker.name,
    cwd: worker.cwd,
    session_id: worker.sessionId,
    ...(worker.choices && { config_options: worker.choices }),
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

export function buildConversationSummaries(workers: Iterable<WorkerRecord>): ConversationSummary[] {
  const grouped = new Map<string, WorkerRecord[]>();
  for (const worker of workers) {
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
  for (const [conversationId, convWorkers] of grouped.entries()) {
    let activeCount = 0;
    let pendingPermissions = 0;
    let lastActivityAt = "";
    const workerNames: string[] = [];

    for (const w of convWorkers) {
      if (activeStatuses.has(w.status)) activeCount += 1;
      pendingPermissions += w.pendingPermissions.size;
      workerNames.push(w.name);
      if (w.updatedAt > lastActivityAt) {
        lastActivityAt = w.updatedAt;
      }
    }

    summaries.push({
      conversation_id: conversationId,
      worker_count: convWorkers.length,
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

function projectMainMessage(
  msg: MainInboxMessage,
  waiterDeliveredIds?: ReadonlySet<string>,
): MainInboxMessage {
  if (waiterDeliveredIds?.has(msg.id)) {
    return { ...msg, delivered_to_waiter: true };
  }
  return msg;
}

export interface PollEventsContext {
  workers: ReadonlyMap<string, WorkerRecord>;
  mainInbox: readonly MainInboxMessage[];
  waiterDeliveredIds?: ReadonlySet<string>;
  activeWorkerByConversation: Map<string, string>;
  workerId?: string;
  sinceSeq: number;
  conversationId?: string;
  focusSeq?: number;
  focusConversationId?: string | null;
}

function resolveScopedPaneState(ctx: Omit<PollEventsContext, "sinceSeq">) {
  const scope = normalizeConversationId(ctx.conversationId);
  const availableConversations = scope
    ? undefined
    : buildConversationSummaries(ctx.workers.values());
  const focusFields =
    !scope && typeof ctx.focusSeq === "number"
      ? {
          focus_seq: ctx.focusSeq,
          focus_conversation_id: ctx.focusConversationId ?? null,
        }
      : {};
  const workers = Array.from(ctx.workers.values())
    .filter((w) => w.conversationId === scope)
    .map((w) => toWorkerSummary(w, ctx.mainInbox));
  const requested = ctx.workerId ? ctx.workers.get(ctx.workerId) : undefined;
  const rememberedId = ctx.activeWorkerByConversation.get(scope);
  const remembered = rememberedId ? ctx.workers.get(rememberedId) : undefined;

  const chosenId =
    requested && requested.conversationId === scope
      ? requested.workerId
      : remembered && remembered.conversationId === scope
        ? remembered.workerId
        : (workers[0]?.worker_id ?? null);
  const worker = chosenId ? ctx.workers.get(chosenId) : undefined;
  if (worker) {
    ctx.activeWorkerByConversation.set(scope, worker.workerId);
  }
  return {
    scope,
    workers,
    availableConversations,
    focusFields,
    worker: worker ?? null,
  };
}

export function buildPaneSummaryResult(
  ctx: Omit<PollEventsContext, "sinceSeq">,
): PaneSummaryResult {
  const { scope, workers, availableConversations, focusFields, worker } =
    resolveScopedPaneState(ctx);
  return {
    conversation_id: scope || null,
    workers,
    active_worker_id: worker?.workerId ?? null,
    ...(availableConversations ? { available_conversations: availableConversations } : {}),
    ...focusFields,
  };
}

export function buildPollEventsResult(ctx: PollEventsContext): PollEventsResult {
  const { scope, workers, availableConversations, focusFields, worker } =
    resolveScopedPaneState(ctx);
  const inbox = ctx.mainInbox
    .filter((m) => m.conversation_id === scope)
    .map((m) => projectMainMessage(m, ctx.waiterDeliveredIds));
  // The sidebar never acknowledges waiter-delivered messages, so they must not hold up the rest.
  const scopedMessages = sliceMessagesPage(
    [...inbox.filter((m) => !m.delivered_to_waiter), ...inbox.filter((m) => m.delivered_to_waiter)],
    MAX_POLL_MESSAGES_BYTES,
  );

  if (!worker) {
    return {
      conversation_id: scope || null,
      workers,
      active_worker_id: null,
      events: [],
      pending_permissions: [],
      next_seq: 0,
      has_more: false,
      main_messages: scopedMessages,
      ...(availableConversations ? { available_conversations: availableConversations } : {}),
      ...focusFields,
    };
  }

  const effectiveSinceSeq = ctx.workerId && worker.workerId === ctx.workerId ? ctx.sinceSeq : 0;
  const remainingEvents = worker.events.filter((e) => e.seq > effectiveSinceSeq);
  const pendingPermissions: PendingPermissionSummary[] = Array.from(
    worker.pendingPermissions.values(),
  ).map((p) => ({
    request_id: p.requestId,
    tool_call_id: p.toolCallId,
    title: p.title,
    options: p.options,
    ...(p.workerRule ? { worker_rule: p.workerRule } : {}),
    ts: p.ts,
  }));

  const lastSeq = Math.max(effectiveSinceSeq, worker.nextSeq - 1);
  const payload: PollEventsResult = {
    conversation_id: scope || null,
    workers,
    active_worker_id: worker.workerId,
    events: [],
    pending_permissions: pendingPermissions,
    next_seq: lastSeq,
    has_more: false,
    main_messages: scopedMessages,
    ...(availableConversations ? { available_conversations: availableConversations } : {}),
    ...focusFields,
  };
  // Events get whatever the rest of the result leaves free.
  const eventsBudget = Math.min(
    MAX_POLL_EVENTS_BYTES,
    MAX_TOOL_RESULT_BYTES - jsonByteLength(payload) - POLL_RESPONSE_HEADROOM_BYTES,
  );
  const { page, hasMore } = sliceEventsPage(remainingEvents, Math.max(512, eventsBudget));

  return {
    ...payload,
    events: page,
    next_seq: hasMore ? (page.at(-1)?.seq ?? lastSeq) : lastSeq,
    has_more: hasMore,
  };
}

export function buildWorkerResult(
  worker: WorkerRecord,
  mainInbox: readonly MainInboxMessage[],
  tailLines?: number,
  waiterDeliveredIds?: ReadonlySet<string>,
  allTurns = false,
): WorkerResultPayload {
  const hasCurrentTurn = worker.currentTurnText.trim().length > 0;
  const rawMessage = allTurns
    ? hasCurrentTurn
      ? [...worker.assistantChunks, worker.currentTurnText].join("\n\n")
      : worker.assistantChunks.join("\n\n")
    : hasCurrentTurn
      ? worker.currentTurnText
      : (worker.assistantChunks.at(-1) ?? "");

  let finalMessage = rawMessage;
  if (typeof tailLines === "number" && tailLines > 0) {
    const lines = rawMessage.split("\n");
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
    ...(worker.parentWorkerId ? { parent_worker_id: worker.parentWorkerId } : {}),
    depth: worker.depth,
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
    main_messages: mainInbox
      .filter((m) => m.sender === worker.workerId && m.conversation_id === worker.conversationId)
      .map((m) => projectMainMessage(m, waiterDeliveredIds)),
  };
}
