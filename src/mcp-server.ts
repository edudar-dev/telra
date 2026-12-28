import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { daemonHttpRequest, ensureDaemonRunning } from "./runtime.ts";
import {
  AUX_PANE_TAB_KEY,
  AUX_PANE_TITLE,
  normalizeConversationId,
  UI_MIME_TYPE,
  UI_RESOURCE_URI,
  type PollEventsResult,
  type WorkerResultPayload,
  type WorkerSummary,
} from "./types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HTML_PATH = path.resolve(__dirname, "..", "ui", "sidebar.html");

const PANE_META = {
  ui: { resourceUri: UI_RESOURCE_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      {
        type: "aux_pane",
        title: AUX_PANE_TITLE,
        tabKey: AUX_PANE_TAB_KEY,
        hideFloatingComposer: true,
      },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

const CONVERSATION_ID_PROP = {
  type: "string",
  description:
    "Main agent conversation/session ID that owns this worker. Auto-injected by the Tether PreToolUse hook when omitted.",
};

const TOOLS = [
  {
    name: "spawn_worker",
    title: "Spawn Worker",
    description:
      "Spawn an isolated agy acp worker session tied to the current conversation with exact model, thought_level (effort), and mode settings. Non-blocking; returns { worker_id, conversation_id, status, warnings } and opens/refreshes the Tether aux_pane sidebar.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        name: { type: "string", description: "Short human-readable worker name." },
        prompt: { type: "string", description: "Initial task prompt for the worker." },
        cwd: { type: "string", description: "Working directory for the worker session." },
        model: { type: "string", description: "Model ID (applied first)." },
        thought_level: {
          type: "string",
          description: "Reasoning effort level (applied second, e.g. low, medium, high).",
        },
        mode: {
          type: "string",
          enum: ["default", "accept-edits", "auto", "always-proceed", "plan"],
          description: "Execution mode (applied third).",
        },
      },
    },
    _meta: PANE_META,
  },
  {
    name: "follow_up_worker",
    title: "Follow Up Worker",
    description:
      "Send a follow-up prompt to an existing worker in the current conversation. Non-blocking immediate ACK. If the worker is running and interrupt is false, steers mid-turn; if interrupt is true, cancels the active turn first.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
        prompt: { type: "string" },
        interrupt: { type: "boolean", default: false },
      },
      required: ["worker_id", "prompt"],
    },
  },
  {
    name: "list_workers",
    title: "List Workers",
    description:
      "List compact status summaries for active and recent worker sessions started from the current conversation.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
      },
    },
  },
  {
    name: "get_worker_result",
    title: "Get Worker Result",
    description:
      "Fetch a worker's final assistant message, modified files/tool summary, and error/warning state without dumping raw streaming logs.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
        tail_lines: {
          type: "number",
          description: "Optional maximum trailing lines of final_message to return.",
        },
      },
      required: ["worker_id"],
    },
  },
  {
    name: "open_workers_pane",
    title: "Tether",
    description:
      "Open or focus the persistent Tether aux_pane sidebar for the current conversation without spawning a worker.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
      },
    },
    _meta: PANE_META,
  },
  // --- App-only tools (invisible to main agent) ---
  {
    name: "poll_events",
    title: "Poll Worker Events",
    description: "App-only cursor-based delta fetch returning worker summaries and new events.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
        since_seq: { type: "number", default: 0 },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "steer_worker",
    title: "Steer Worker",
    description: "App-only non-blocking mid-turn concurrent session/prompt steer.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
        prompt: { type: "string" },
        deny_pending_and_steer: { type: "boolean", default: false },
      },
      required: ["worker_id", "prompt"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "interrupt_worker",
    title: "Interrupt Worker",
    description: "App-only cancel current turn and optionally dispatch a replacement prompt.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
        prompt: { type: "string" },
      },
      required: ["worker_id"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "resolve_permission",
    title: "Resolve Permission",
    description: "App-only handler to approve or deny a pending session/request_permission call.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
        request_id: { type: ["string", "number"] },
        decision: { type: "string", description: "allow, allow_always, deny, cancel, or optionId" },
      },
      required: ["worker_id", "request_id", "decision"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "set_worker_config",
    title: "Set Worker Config",
    description: "App-only config update applied strictly in model -> thought_level -> mode order.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
        model: { type: "string" },
        thought_level: { type: "string" },
        mode: {
          type: "string",
          enum: ["default", "accept-edits", "auto", "always-proceed", "plan"],
        },
      },
      required: ["worker_id"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "close_worker",
    title: "Close Worker",
    description: "App-only action to cancel and close/archive a worker session.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
      },
      required: ["worker_id"],
    },
    _meta: APP_ONLY_META,
  },
];

function readSidebarHtml(): string {
  const htmlPath = process.env.TETHER_SIDEBAR_HTML?.trim() || DEFAULT_HTML_PATH;
  return fs.readFileSync(htmlPath, "utf8");
}

function send(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function toCompactList(workers: WorkerSummary[]) {
  return workers.map((w) => ({
    worker_id: w.worker_id,
    conversation_id: w.conversation_id,
    name: w.name,
    model: w.model,
    thought_level: w.thought_level,
    mode: w.mode,
    status: w.status,
    pending_permissions: w.pending_permissions,
    last_seq: w.last_seq,
  }));
}

function extractConversationIdFromMeta(meta?: Record<string, unknown>): string {
  if (!meta || typeof meta !== "object") return "";
  const direct =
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

function resolveConversationId(
  args: Record<string, unknown>,
  meta?: Record<string, unknown>,
): string {
  const fromMeta = extractConversationIdFromMeta(meta);
  if (fromMeta) return fromMeta;
  const fromArgs = normalizeConversationId(args.conversation_id ?? args.conversationId);
  if (fromArgs) return fromArgs;
  return normalizeConversationId(process.env.ANTIGRAVITY_CONVERSATION_ID);
}

async function handleToolCall(
  name: string,
  args: Record<string, unknown>,
  meta?: Record<string, unknown>,
) {
  const info = await ensureDaemonRunning();
  const conversationId = resolveConversationId(args, meta);
  const scopedArgs = { ...args, conversation_id: conversationId };

  switch (name) {
    case "open_workers_pane": {
      const res = await daemonHttpRequest<PollEventsResult>(
        info,
        "GET",
        `/events?since_seq=0&conversation_id=${encodeURIComponent(conversationId)}`,
      );
      if (res.status >= 400) {
        return toolError(res.data);
      }
      const compact = {
        conversation_id: res.data.conversation_id,
        workers: toCompactList(res.data.workers),
        active_worker_id: res.data.active_worker_id,
        ...(res.data.available_conversations
          ? { available_conversations: res.data.available_conversations }
          : {}),
      };
      return {
        content: [{ type: "text", text: JSON.stringify(compact) }],
        structuredContent: res.data,
      };
    }

    case "spawn_worker": {
      // Entrypoint launches may pass {} with no prompt; fall back gracefully to pane view.
      if (typeof args.prompt !== "string" || !args.prompt.trim()) {
        const res = await daemonHttpRequest<PollEventsResult>(
          info,
          "GET",
          `/events?since_seq=0&conversation_id=${encodeURIComponent(conversationId)}`,
        );
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                conversation_id: res.data.conversation_id,
                workers: toCompactList(res.data.workers),
                ...(res.data.available_conversations
                  ? { available_conversations: res.data.available_conversations }
                  : {}),
              }),
            },
          ],
          structuredContent: res.data,
        };
      }
      const res = await daemonHttpRequest<{
        worker_id: string;
        conversation_id: string;
        status: string;
        warnings: string[];
      }>(info, "POST", "/workers/spawn", scopedArgs);
      if (res.status >= 400) {
        return toolError(res.data);
      }
      const effectiveConv = res.data.conversation_id || conversationId;
      const snapshot = await daemonHttpRequest<PollEventsResult>(
        info,
        "GET",
        `/events?worker_id=${encodeURIComponent(res.data.worker_id)}&since_seq=0&conversation_id=${encodeURIComponent(effectiveConv)}`,
      );
      return {
        content: [{ type: "text", text: JSON.stringify(res.data) }],
        structuredContent: {
          ...res.data,
          ...(snapshot.status < 400 ? snapshot.data : {}),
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
      const workerId = encodeURIComponent(String(args.worker_id ?? ""));
      const tail =
        typeof args.tail_lines === "number" && args.tail_lines > 0
          ? `&tail_lines=${Math.floor(args.tail_lines)}`
          : "";
      const convParam = `&conversation_id=${encodeURIComponent(conversationId)}`;
      const res = await daemonHttpRequest<WorkerResultPayload>(
        info,
        "GET",
        `/result?worker_id=${workerId}${tail}${convParam}`,
      );
      if (res.status >= 400) return toolError(res.data);
      return {
        content: [{ type: "text", text: JSON.stringify(res.data) }],
        structuredContent: res.data,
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
        structuredContent: res.data,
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

    default:
      return toolError({ error: { code: "UNKNOWN_TOOL", message: `Unknown tool: ${name}` } });
  }
}

function toolError(data: unknown) {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

async function handleRequest(msg: {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
}): Promise<void> {
  const id = msg.id;
  const method = msg.method;
  const params = msg.params ?? {};

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }

  if (id === undefined) {
    return;
  }

  if (method === "initialize") {
    const clientVersion =
      typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: clientVersion,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: "tether",
          version: "0.1.0",
        },
      },
    });
    return;
  }

  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: { tools: TOOLS },
    });
    return;
  }

  if (method === "resources/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        resources: [
          {
            uri: UI_RESOURCE_URI,
            name: "Tether",
            description:
              "Single persistent aux_pane view for monitoring and steering agy acp workers.",
            mimeType: UI_MIME_TYPE,
            _meta: {
              ui: {
                prefersBorder: false,
                csp: {
                  resourceDomains: ["https://fonts.googleapis.com", "https://fonts.gstatic.com"],
                },
              },
            },
          },
        ],
      },
    });
    return;
  }

  if (method === "resources/read") {
    const uri = String(params.uri ?? "");
    if (uri !== UI_RESOURCE_URI) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32002, message: `Resource not found: ${uri}` },
      });
      return;
    }
    try {
      const html = readSidebarHtml();
      send({
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            {
              uri: UI_RESOURCE_URI,
              mimeType: UI_MIME_TYPE,
              text: html,
              _meta: {
                ui: {
                  prefersBorder: false,
                  csp: {
                    resourceDomains: ["https://fonts.googleapis.com", "https://fonts.gstatic.com"],
                  },
                },
              },
            },
          ],
        },
      });
    } catch (err) {
      send({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return;
  }

  if (method === "tools/call") {
    const name = String(params.name ?? "");
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const meta =
      params._meta && typeof params._meta === "object"
        ? (params._meta as Record<string, unknown>)
        : undefined;
    try {
      const result = await handleToolCall(name, args, meta);
      send({ jsonrpc: "2.0", id, result });
    } catch (err) {
      send({
        jsonrpc: "2.0",
        id,
        result: toolError({
          error: {
            code: "DAEMON_ERROR",
            message: err instanceof Error ? err.message : String(err),
          },
        }),
      });
    }
    return;
  }

  send({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: { id?: string | number; method?: string; params?: Record<string, unknown> };
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  void handleRequest(msg);
});
