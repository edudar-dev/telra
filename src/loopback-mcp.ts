import crypto from "node:crypto";
import http from "node:http";
import { AcpTimeoutError } from "./acp-client.ts";
import {
  VALID_MODES,
  WorkerError,
  type CloseWorkerResult,
  type CompactWorkerSummary,
  type FollowUpWorkerResult,
  type PostMessageResult,
  type SpawnWorkerInput,
  type SpawnWorkerResult,
  type WorkerResultPayload,
} from "./types.ts";
import { VERSION } from "./version.ts";

export type BusSpawnWorkerInput = Omit<SpawnWorkerInput, "conversation_id" | "parent_worker_id">;

export interface LoopbackMcpHandlers {
  postMessage: (
    senderWorkerId: string,
    recipient: string,
    body: string,
  ) => Promise<PostMessageResult> | PostMessageResult;
  spawnWorker: (
    callerWorkerId: string,
    input: BusSpawnWorkerInput,
    options?: { signal?: AbortSignal },
  ) => Promise<SpawnWorkerResult> | SpawnWorkerResult;
  followUpWorker: (
    callerWorkerId: string,
    workerId: string,
    prompt: string,
    interrupt?: boolean,
  ) => Promise<FollowUpWorkerResult> | FollowUpWorkerResult;
  getWorkerResult: (
    callerWorkerId: string,
    workerId: string,
    tailLines?: number,
  ) => Promise<WorkerResultPayload> | WorkerResultPayload;
  listWorkers: (
    callerWorkerId: string,
  ) =>
    | Promise<{ conversation_id: string | null; workers: CompactWorkerSummary[] }>
    | { conversation_id: string | null; workers: CompactWorkerSummary[] };
  closeWorker: (
    callerWorkerId: string,
    workerId: string,
  ) => Promise<CloseWorkerResult> | CloseWorkerResult;
}

export const TELRA_BUS_TOOLS = [
  {
    name: "post_message",
    description:
      'Send a message to another worker in the current conversation (recipient=worker_id or worker name, with or without leading @) or to the main orchestrator inbox (recipient="main").',
    inputSchema: {
      type: "object",
      properties: {
        recipient: {
          type: "string",
          description: 'Target worker_id, worker name (with or without leading @), or "main"',
        },
        body: { type: "string", description: "Message text" },
      },
      required: ["recipient", "body"],
    },
  },
  {
    name: "spawn_worker",
    description:
      "Spawn a child agy acp worker session in the same conversation with optional agent role loading and exact model, thought_level (effort), and mode settings. Non-blocking; returns { worker_id, name, conversation_id, parent_worker_id, depth, status, warnings }.",
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          description:
            "Optional agent role name resolved from <TELRA_AGENTS_DIR|~/.gemini/config/agents>/<agent>.md (frontmatter stripped and prepended to the initial prompt).",
        },
        name: {
          type: "string",
          description:
            "Short human-readable worker name (auto-disambiguated with -2, -3, ... if an active worker in the same conversation already uses it; defaults to agent when omitted).",
        },
        prompt: { type: "string", description: "Initial task prompt for the worker." },
        cwd: {
          type: "string",
          description: "Working directory for the worker session. Defaults to the caller's cwd.",
        },
        model: { type: "string", description: "Model ID (applied first)." },
        thought_level: {
          type: "string",
          description: "Reasoning effort level (applied second, e.g. low, medium, high).",
        },
        mode: {
          type: "string",
          enum: [...VALID_MODES],
          description:
            "Execution mode (applied third). Defaults to the caller's mode and cannot be more permissive than the caller's mode.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "follow_up_worker",
    description:
      "Send a follow-up prompt to an existing worker in the current conversation. Non-blocking immediate ACK. If the worker is running and interrupt is false, steers mid-turn; if interrupt is true, cancels the active turn first.",
    inputSchema: {
      type: "object",
      properties: {
        worker_id: { type: "string" },
        prompt: { type: "string" },
        interrupt: { type: "boolean", default: false },
      },
      required: ["worker_id", "prompt"],
    },
  },
  {
    name: "get_worker_result",
    description:
      "Fetch a worker's final assistant message, modified files/tool summary, and error/warning state without dumping raw streaming logs.",
    inputSchema: {
      type: "object",
      properties: {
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
    name: "list_workers",
    description:
      "List compact status summaries for active and recent worker sessions in the current conversation.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "close_worker",
    description: "Cancel and close/archive a worker session in the current conversation.",
    inputSchema: {
      type: "object",
      properties: {
        worker_id: { type: "string" },
      },
      required: ["worker_id"],
    },
  },
];

function sendJsonRpcResult(
  res: http.ServerResponse,
  id: string | number | null,
  result: unknown,
): void {
  if (res.headersSent || res.destroyed || res.writableEnded) {
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
}

function sendStructuredToolError(
  res: http.ServerResponse,
  id: string | number | null,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): void {
  const payload = {
    error: {
      code,
      message,
      ...(details ? { details } : {}),
    },
  };
  sendJsonRpcResult(res, id, {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  });
}

export class LoopbackMcpServer {
  private server: http.Server | null = null;
  private tokens = new Map<string, string>(); // token -> workerId
  private port = 0;
  private handlers: LoopbackMcpHandlers;

  constructor(handlers: LoopbackMcpHandlers) {
    this.handlers = handlers;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  registerWorker(workerId: string): string {
    const token = crypto.randomBytes(24).toString("hex");
    this.tokens.set(token, workerId);
    return token;
  }

  unregisterWorker(workerId: string): void {
    for (const [token, id] of this.tokens) {
      if (id === workerId) {
        this.tokens.delete(token);
      }
    }
  }

  private async handleToolCall(
    res: http.ServerResponse,
    id: string | number | null,
    callerWorkerId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<void> {
    try {
      switch (name) {
        case "post_message": {
          const recipient = String(args.recipient ?? "").trim();
          const body = String(args.body ?? "");
          if (!recipient || !body) {
            sendStructuredToolError(res, id, "INVALID_INPUT", "recipient and body are required");
            return;
          }
          const outcome = await this.handlers.postMessage(callerWorkerId, recipient, body);
          sendJsonRpcResult(res, id, {
            ...(outcome.ok ? {} : { isError: true }),
            content: [{ type: "text", text: JSON.stringify(outcome) }],
            structuredContent: outcome,
          });
          return;
        }

        case "spawn_worker": {
          const prompt = typeof args.prompt === "string" ? args.prompt : "";
          if (!prompt.trim()) {
            sendStructuredToolError(res, id, "INVALID_INPUT", "prompt is required");
            return;
          }
          if (res.destroyed || res.writableEnded) {
            return;
          }
          const input: BusSpawnWorkerInput = {
            prompt,
            ...(typeof args.agent === "string" ? { agent: args.agent } : {}),
            ...(typeof args.name === "string" ? { name: args.name } : {}),
            ...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
            ...(typeof args.model === "string" ? { model: args.model } : {}),
            ...(typeof args.thought_level === "string"
              ? { thought_level: args.thought_level }
              : {}),
            ...(typeof args.mode === "string" ? { mode: args.mode } : {}),
          };
          const abortController = new AbortController();
          const onClose = () => {
            if (!res.writableEnded) {
              abortController.abort(new Error("Client disconnected before spawn completed"));
            }
          };
          res.on("close", onClose);
          try {
            const outcome = await this.handlers.spawnWorker(callerWorkerId, input, {
              signal: abortController.signal,
            });
            if (res.destroyed || res.writableEnded) {
              if (!res.writableEnded) {
                try {
                  await this.handlers.closeWorker(callerWorkerId, outcome.worker_id);
                } catch (closeErr) {
                  if (!(closeErr instanceof WorkerError && closeErr.code === "WORKER_NOT_FOUND")) {
                    throw closeErr;
                  }
                }
              }
              return;
            }
            sendJsonRpcResult(res, id, {
              content: [{ type: "text", text: JSON.stringify(outcome) }],
              structuredContent: outcome,
            });
          } finally {
            res.off("close", onClose);
          }
          return;
        }

        case "follow_up_worker": {
          const workerId = typeof args.worker_id === "string" ? args.worker_id.trim() : "";
          const prompt = typeof args.prompt === "string" ? args.prompt : "";
          if (!workerId || !prompt.trim()) {
            sendStructuredToolError(res, id, "INVALID_INPUT", "worker_id and prompt are required");
            return;
          }
          const interrupt = Boolean(args.interrupt);
          const outcome = await this.handlers.followUpWorker(
            callerWorkerId,
            workerId,
            prompt,
            interrupt,
          );
          sendJsonRpcResult(res, id, {
            content: [{ type: "text", text: JSON.stringify(outcome) }],
            structuredContent: outcome,
          });
          return;
        }

        case "get_worker_result": {
          const workerId = typeof args.worker_id === "string" ? args.worker_id.trim() : "";
          if (!workerId) {
            sendStructuredToolError(res, id, "INVALID_INPUT", "worker_id is required");
            return;
          }
          const tailLines =
            typeof args.tail_lines === "number" &&
            Number.isFinite(args.tail_lines) &&
            args.tail_lines > 0
              ? Math.floor(args.tail_lines)
              : undefined;
          const outcome = await this.handlers.getWorkerResult(callerWorkerId, workerId, tailLines);
          sendJsonRpcResult(res, id, {
            content: [{ type: "text", text: JSON.stringify(outcome) }],
            structuredContent: outcome,
          });
          return;
        }

        case "list_workers": {
          const outcome = await this.handlers.listWorkers(callerWorkerId);
          sendJsonRpcResult(res, id, {
            content: [{ type: "text", text: JSON.stringify(outcome.workers) }],
            structuredContent: outcome,
          });
          return;
        }

        case "close_worker": {
          const workerId = typeof args.worker_id === "string" ? args.worker_id.trim() : "";
          if (!workerId) {
            sendStructuredToolError(res, id, "INVALID_INPUT", "worker_id is required");
            return;
          }
          const outcome = await this.handlers.closeWorker(callerWorkerId, workerId);
          sendJsonRpcResult(res, id, {
            content: [{ type: "text", text: JSON.stringify(outcome) }],
            structuredContent: outcome,
          });
          return;
        }

        default: {
          sendStructuredToolError(res, id, "UNKNOWN_TOOL", `Unknown tool: ${name}`);
          return;
        }
      }
    } catch (err) {
      if (res.headersSent || res.destroyed || res.writableEnded) {
        return;
      }
      if (err instanceof WorkerError) {
        const payload = err.toJSON();
        sendJsonRpcResult(res, id, {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        });
        return;
      }
      if (err instanceof AcpTimeoutError) {
        sendStructuredToolError(res, id, err.code, err.message);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      sendStructuredToolError(res, id, "INTERNAL_ERROR", message);
    }
  }

  async start(): Promise<string> {
    if (this.server) return this.url;

    const server = http.createServer(async (req, res) => {
      if (req.method !== "POST" || req.url !== "/mcp") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }

      const authHeader = req.headers.authorization ?? "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const callerWorkerId = this.tokens.get(token);
      if (!callerWorkerId) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      let rawBody = "";
      try {
        rawBody = await readBody(req);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid request body" }));
        return;
      }

      let msg: { id?: string | number; method?: string; params?: Record<string, unknown> };
      try {
        msg = JSON.parse(rawBody);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          }),
        );
        return;
      }

      const id = msg.id ?? null;

      if (msg.method === "initialize") {
        sendJsonRpcResult(res, id, {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "telra_bus", version: VERSION },
        });
        return;
      }

      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }

      if (msg.method === "tools/list") {
        sendJsonRpcResult(res, id, { tools: TELRA_BUS_TOOLS });
        return;
      }

      if (msg.method === "tools/call") {
        const params = msg.params ?? {};
        const name = String(params.name ?? "");
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        await this.handleToolCall(res, id, callerWorkerId, name, args);
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        }),
      );
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr === "object") {
          this.port = addr.port;
        }
        resolve();
      });
    });

    this.server = server;
    return this.url;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
