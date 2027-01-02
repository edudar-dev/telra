import type { ClientAccess } from "./client-access.ts";
import type { Host } from "../daemon/host.ts";
import { daemonHttpRequest } from "../daemon/daemon-client.ts";
import { ensureCurrentDaemonRunning } from "../daemon/daemon-replacement.ts";
import { boundWorkerResultPayload } from "../workers/event-limits.ts";
import { validateToolArguments } from "./mcp-schema.ts";
import { toolsFor } from "./mcp-tools.ts";
import {
  DEFAULT_ACP_REQUEST_TIMEOUT_MS,
  MAX_TOOL_RESULT_BYTES,
  normalizeConversationId,
  type PaneSummaryResult,
  type PollEventsResult,
  type SpawnWorkerResult,
  type WorkerResultPayload,
  type WorkerSummary,
} from "../types.ts";
import { VERSION } from "../version.ts";
import { toCompactWorkerSummaries } from "../workers/worker-views.ts";

export function toCompactList(workers: WorkerSummary[]) {
  return toCompactWorkerSummaries(workers);
}

export function extractConversationIdFromMeta(meta?: Record<string, unknown>): string {
  if (!meta || typeof meta !== "object") return "";
  // Antigravity also sends `root_conversation_id`, which is deliberately not read: the
  // PreToolUse hook scopes to the calling conversation, and both must agree.
  const direct =
    meta["antigravity.google/conversation_id"] ??
    meta.conversationId ??
    meta.conversation_id ??
    meta["com.google.antigravity/conversationId"] ??
    meta["com.google.antigravity/conversation_id"] ??
    meta.cascadeId ??
    meta.cascade_id;
  if (typeof direct === "string" && direct.trim()) return direct.trim();

  const nested = meta["com.google.antigravity/conversation"] ?? meta.conversation;
  if (typeof nested === "string" && nested.trim()) return nested.trim();
  if (nested && typeof nested === "object") {
    const obj = nested as Record<string, unknown>;
    const id = obj.conversationId ?? obj.conversation_id ?? obj.id;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  return "";
}

export function resolveConversationId(
  args: Record<string, unknown>,
  meta?: Record<string, unknown>,
): string {
  const fromMeta = extractConversationIdFromMeta(meta);
  if (fromMeta) return fromMeta;
  const fromArgs = normalizeConversationId(args.conversation_id);
  if (fromArgs) return fromArgs;
  return normalizeConversationId(process.env.ANTIGRAVITY_CONVERSATION_ID);
}

export function toolError(data: unknown) {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

/**
 * A result of a pane tool. Other conversations are for the sidebar's picker alone, so
 * they leave the text the model reads, and `structuredContent` too unless the host keeps
 * that for the sidebar.
 */
function paneResult(summary: PaneSummaryResult, access: ClientAccess) {
  const {
    available_conversations: conversations,
    focus_conversation_id: focused,
    focus_seq: focusSeq,
    ...own
  } = summary;
  const picker = {
    available_conversations: conversations,
    focus_conversation_id: focused,
    focus_seq: focusSeq,
  };
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          conversation_id: own.conversation_id,
          workers: toCompactList(own.workers),
          active_worker_id: own.active_worker_id,
        }),
      },
    ],
    structuredContent: access === "sidebar-host" ? { ...own, ...picker } : own,
  };
}

/** Handle a tool call in the calling host's conversation. */
export async function handleToolCall(
  name: string,
  rawArgs: unknown,
  meta: Record<string, unknown> | undefined,
  client: { access: ClientAccess; host: Host },
) {
  const { access, host } = client;
  const tool = toolsFor(access, host).find((candidate) => candidate.name === name);
  if (!tool) {
    return toolError({ error: { code: "UNKNOWN_TOOL", message: `Unknown tool: ${name}` } });
  }
  const validation = validateToolArguments(tool.inputSchema, rawArgs);
  if (!validation.ok) {
    return toolError({
      error: {
        code: "INVALID_INPUT",
        message: validation.message,
        details: validation.details,
      },
    });
  }
  const args = validation.args;

  const paneAccess = host === "codex" ? "plain" : access;
  // A stale sidebar argument or an unrelated environment variable must never select
  // another chat. Without a thread, the daemon would expose its conversation picker.
  const conversationId =
    host === "codex" ? normalizeConversationId(meta?.threadId) : resolveConversationId(args, meta);
  if (host === "codex" && !conversationId) {
    return toolError({
      error: { code: "MISSING_THREAD", message: "Codex did not provide a thread ID." },
    });
  }
  const info = await ensureCurrentDaemonRunning();
  const scopedArgs = { ...args, conversation_id: conversationId };

  switch (name) {
    case "open_workers_pane": {
      const focusParam = conversationId ? "&focus=1" : "";
      const res = await daemonHttpRequest<PaneSummaryResult>(
        info,
        "GET",
        `/events?include_events=0&conversation_id=${encodeURIComponent(conversationId)}${focusParam}`,
      );
      if (res.status >= 400) {
        return toolError(res.data);
      }
      return paneResult(res.data, paneAccess);
    }

    case "spawn_worker": {
      // Entrypoint launches may pass {} with no prompt; fall back gracefully to pane view.
      if (typeof args.prompt !== "string" || !args.prompt.trim()) {
        if (host === "codex") {
          return toolError({
            error: { code: "INVALID_INPUT", message: "Codex workers require a non-empty prompt." },
          });
        }
        const focusParam = conversationId ? "&focus=1" : "";
        const res = await daemonHttpRequest<PaneSummaryResult>(
          info,
          "GET",
          `/events?include_events=0&conversation_id=${encodeURIComponent(conversationId)}${focusParam}`,
        );
        if (res.status >= 400) {
          return toolError(res.data);
        }
        return paneResult(res.data, paneAccess);
      }
      const externalSpawnArgs: Record<string, unknown> = { ...scopedArgs };
      delete externalSpawnArgs.parent_worker_id;
      const res = await daemonHttpRequest<SpawnWorkerResult>(
        info,
        "POST",
        "/workers/spawn",
        externalSpawnArgs,
        DEFAULT_ACP_REQUEST_TIMEOUT_MS + 5_000,
      );
      if (res.status >= 400) {
        return toolError(res.data);
      }
      const effectiveConv = res.data.conversation_id || conversationId;
      const focusParam = effectiveConv ? "&focus=1" : "";
      const snapshot = await daemonHttpRequest<PaneSummaryResult>(
        info,
        "GET",
        `/events?worker_id=${encodeURIComponent(res.data.worker_id)}&include_events=0&conversation_id=${encodeURIComponent(effectiveConv)}${focusParam}`,
      );
      return {
        content: [{ type: "text", text: JSON.stringify(res.data) }],
        structuredContent: {
          ...res.data,
          ...(snapshot.status < 400 ? paneResult(snapshot.data, paneAccess).structuredContent : {}),
          conversation_id: effectiveConv || null,
        },
      };
    }

    case "follow_up_worker": {
      const res = await daemonHttpRequest(info, "POST", "/workers/follow-up", scopedArgs);
      if (res.status >= 400) return toolError(res.data);
      return {
        content: [{ type: "text", text: JSON.stringify(res.data) }],
        structuredContent: res.data,
      };
    }

    case "list_workers": {
      const res = await daemonHttpRequest<{ workers: WorkerSummary[] }>(
        info,
        "GET",
        `/workers?conversation_id=${encodeURIComponent(conversationId)}`,
      );
      if (res.status >= 400) return toolError(res.data);
      const compact = toCompactList(res.data.workers);
      return {
        content: [{ type: "text", text: JSON.stringify(compact) }],
        structuredContent: { conversation_id: conversationId || null, workers: compact },
      };
    }

    case "get_worker_result": {
      const workerId = encodeURIComponent(args.worker_id as string);
      const tail = typeof args.tail_lines === "number" ? `&tail_lines=${args.tail_lines}` : "";
      const allTurns = args.all_turns === true ? "&all_turns=true" : "";
      const convParam = `&conversation_id=${encodeURIComponent(conversationId)}`;
      const res = await daemonHttpRequest<WorkerResultPayload>(
        info,
        "GET",
        `/result?worker_id=${workerId}${tail}${allTurns}${convParam}`,
      );
      if (res.status >= 400) return toolError(res.data);
      const bounded = boundWorkerResultPayload(res.data, MAX_TOOL_RESULT_BYTES, {
        keepTail: typeof args.tail_lines === "number",
      });
      return {
        content: [{ type: "text", text: JSON.stringify(bounded) }],
        structuredContent: bounded,
      };
    }

    case "poll_events": {
      const params = new URLSearchParams();
      if (typeof args.worker_id === "string" && args.worker_id) {
        params.set("worker_id", args.worker_id);
      }
      const sinceSeq = typeof args.since_seq === "number" ? args.since_seq : 0;
      params.set("since_seq", String(sinceSeq));
      params.set("conversation_id", conversationId);
      const res = await daemonHttpRequest<PollEventsResult>(
        info,
        "GET",
        `/events?${params.toString()}`,
      );
      if (res.status >= 400) return toolError(res.data);
      const structuredContent: PollEventsResult = {
        ...res.data,
        diagnostics: {
          ...res.data.diagnostics,
          mcp_version: VERSION,
        },
      };
      if (host === "codex") {
        delete structuredContent.available_conversations;
        delete structuredContent.focus_conversation_id;
        delete structuredContent.focus_seq;
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              conversation_id: res.data.conversation_id,
              active_worker_id: res.data.active_worker_id,
              next_seq: res.data.next_seq,
              count: res.data.events.length,
            }),
          },
        ],
        structuredContent,
      };
    }

    case "steer_worker": {
      const res = await daemonHttpRequest(info, "POST", "/workers/steer", scopedArgs);
      if (res.status >= 400) return toolError(res.data);
      return {
        content: [{ type: "text", text: JSON.stringify(res.data) }],
        structuredContent: res.data,
      };
    }

    case "interrupt_worker": {
      const res = await daemonHttpRequest(info, "POST", "/workers/interrupt", scopedArgs);
      if (res.status >= 400) return toolError(res.data);
      return {
        content: [{ type: "text", text: JSON.stringify(res.data) }],
        structuredContent: res.data,
      };
    }

    case "resolve_permission": {
      const res = await daemonHttpRequest(info, "POST", "/workers/permission", scopedArgs);
      if (res.status >= 400) return toolError(res.data);
      return {
        content: [{ type: "text", text: JSON.stringify(res.data) }],
        structuredContent: res.data,
      };
    }

    case "set_worker_config": {
      const res = await daemonHttpRequest(info, "POST", "/workers/config", scopedArgs);
      if (res.status >= 400) return toolError(res.data);
      return {
        content: [{ type: "text", text: JSON.stringify(res.data) }],
        structuredContent: res.data,
      };
    }

    case "close_worker": {
      const res = await daemonHttpRequest(info, "POST", "/workers/close", scopedArgs);
      if (res.status >= 400) return toolError(res.data);
      return {
        content: [{ type: "text", text: JSON.stringify(res.data) }],
        structuredContent: res.data,
      };
    }

    case "ack_main_messages": {
      const res = await daemonHttpRequest(info, "POST", "/main-messages/ack", scopedArgs);
      if (res.status >= 400) return toolError(res.data);
      return {
        content: [{ type: "text", text: JSON.stringify(res.data) }],
        structuredContent: res.data,
      };
    }

    default:
      return toolError({ error: { code: "UNKNOWN_TOOL", message: `Unknown tool: ${name}` } });
  }
}
