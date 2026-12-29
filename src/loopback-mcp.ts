import crypto from "node:crypto";
import http from "node:http";
import { AcpTimeoutError } from "./acp-client.ts";
import { boundWorkerResultPayload } from "./event-limits.ts";
import { negotiateProtocolVersion, STREAMABLE_HTTP_PROTOCOL_VERSIONS } from "./mcp-protocol.ts";
import { indexToolsByName, type ToolDefinition, validateToolArguments } from "./mcp-schema.ts";
import { readRequestBody } from "./request-body.ts";
import {
  MAX_TOOL_RESULT_BYTES,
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
    allTurns?: boolean,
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

const INVALID_REQUEST = -32600;
const INTERNAL_ERROR = -32603;

export const TELRA_BUS_TOOLS: ToolDefinition[] = [
  {
    name: "post_message",
    description:
      'Send a message to another worker in the current conversation (recipient=worker_id or worker name, with or without leading @) or to the main orchestrator inbox (recipient="main"). Refused for a worker in a more permissive mode than yours.',
    inputSchema: {
      type: "object",
      properties: {
        recipient: {
          type: "string",
          minLength: 1,
          description: 'Target worker_id, worker name (with or without leading @), or "main"',
        },
        body: { type: "string", minLength: 1, description: "Message text" },
      },
      required: ["recipient", "body"],
      additionalProperties: false,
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
        prompt: {
          type: "string",
          minLength: 1,
          description: "Initial task prompt for the worker.",
        },
        cwd: {
          type: "string",
          description:
            "Working directory for the worker session: the caller's cwd (the default) or a directory below it.",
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
      additionalProperties: false,
    },
  },
  {
    name: "follow_up_worker",
    description:
      "Send a follow-up prompt to one of your child workers or their descendants, unless its mode is more permissive than yours. Non-blocking immediate ACK. If the worker is running and interrupt is false, steers mid-turn; if interrupt is true, cancels the active turn first.",
    inputSchema: {
      type: "object",
      properties: {
        worker_id: { type: "string", minLength: 1 },
        prompt: { type: "string", minLength: 1 },
        interrupt: { type: "boolean", default: false },
      },
      required: ["worker_id", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "get_worker_result",
    description:
      "Fetch a worker's latest turn assistant text (in-progress text while running, or all turns joined with blank lines when all_turns is true), modified files/tool summary, and error/warning state without dumping raw streaming logs.",
    inputSchema: {
      type: "object",
      properties: {
        worker_id: { type: "string", minLength: 1 },
        tail_lines: {
          type: "integer",
          minimum: 1,
          description: "Optional maximum trailing lines of final_message to return.",
        },
        all_turns: {
          type: "boolean",
          default: false,
          description:
            "Optional. When true, return assistant text from all turns joined with blank lines instead of only the latest turn.",
        },
      },
      required: ["worker_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_workers",
    description:
      "List compact status summaries for active and recent worker sessions in the current conversation.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "close_worker",
    description: "Cancel and close/archive one of your child workers or their descendants.",
    inputSchema: {
      type: "object",
      properties: {
        worker_id: { type: "string", minLength: 1 },
      },
      required: ["worker_id"],
      additionalProperties: false,
    },
  },
];

export const TELRA_BUS_TOOLS_BY_NAME = indexToolsByName(TELRA_BUS_TOOLS);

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

function sendJsonRpcError(
  res: http.ServerResponse,
  id: string | number | null,
  code: number,
  message: string,
): void {
  if (res.headersSent || res.destroyed || res.writableEnded) {
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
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
    tool: ToolDefinition,
    rawArgs: unknown,
  ): Promise<void> {
    const validation = validateToolArguments(tool.inputSchema, rawArgs);
    if (!validation.ok) {
      sendStructuredToolError(res, id, "INVALID_INPUT", validation.message, validation.details);
      return;
    }
    const args = validation.args;

    try {
      switch (tool.name) {
        case "post_message": {
          const recipient = (args.recipient as string).trim();
          const body = args.body as string;
          if (!recipient) {
            sendStructuredToolError(
              res,
              id,
              "INVALID_INPUT",
              'Invalid argument "recipient": must not be blank',
            );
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
          const prompt = args.prompt as string;
          if (!prompt.trim()) {
            sendStructuredToolError(
              res,
              id,
              "INVALID_INPUT",
              'Invalid argument "prompt": must not be blank',
            );
            return;
          }
          if (res.destroyed || res.writableEnded) {
            return;
          }
          const input: BusSpawnWorkerInput = {
            prompt,
            ...(args.agent !== undefined ? { agent: args.agent as string } : {}),
            ...(args.name !== undefined ? { name: args.name as string } : {}),
            ...(args.cwd !== undefined ? { cwd: args.cwd as string } : {}),
            ...(args.model !== undefined ? { model: args.model as string } : {}),
            ...(args.thought_level !== undefined
              ? { thought_level: args.thought_level as string }
              : {}),
            ...(args.mode !== undefined ? { mode: args.mode as string } : {}),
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
          const workerId = (args.worker_id as string).trim();
          const prompt = args.prompt as string;
          if (!workerId) {
            sendStructuredToolError(
              res,
              id,
              "INVALID_INPUT",
              'Invalid argument "worker_id": must not be blank',
            );
            return;
          }
          if (!prompt.trim()) {
            sendStructuredToolError(
              res,
              id,
              "INVALID_INPUT",
              'Invalid argument "prompt": must not be blank',
            );
            return;
          }
          const interrupt = (args.interrupt as boolean | undefined) ?? false;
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
          const workerId = (args.worker_id as string).trim();
          if (!workerId) {
            sendStructuredToolError(
              res,
              id,
              "INVALID_INPUT",
              'Invalid argument "worker_id": must not be blank',
            );
            return;
          }
          const tailLines = args.tail_lines as number | undefined;
          const allTurns = (args.all_turns as boolean | undefined) ?? false;
          const outcome = await this.handlers.getWorkerResult(
            callerWorkerId,
            workerId,
            tailLines,
            allTurns,
          );
          const bounded = boundWorkerResultPayload(outcome, MAX_TOOL_RESULT_BYTES, {
            keepTail: typeof tailLines === "number",
          });
          sendJsonRpcResult(res, id, {
            content: [{ type: "text", text: JSON.stringify(bounded) }],
            structuredContent: bounded,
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
          const workerId = (args.worker_id as string).trim();
          if (!workerId) {
            sendStructuredToolError(
              res,
              id,
              "INVALID_INPUT",
              'Invalid argument "worker_id": must not be blank',
            );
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
          sendJsonRpcError(res, id, -32602, `Unknown tool: ${tool.name}`);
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

  private async dispatch(
    res: http.ServerResponse,
    id: string | number | null,
    callerWorkerId: string,
    msg: { method?: unknown; params?: unknown },
  ): Promise<void> {
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};

    if (msg.method === "initialize") {
      const protocolVersion = negotiateProtocolVersion(
        params.protocolVersion,
        STREAMABLE_HTTP_PROTOCOL_VERSIONS,
      );
      sendJsonRpcResult(res, id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "telra_bus", version: VERSION },
      });
      return;
    }

    if (msg.method === "ping") {
      sendJsonRpcResult(res, id, {});
      return;
    }

    if (msg.method === "tools/list") {
      sendJsonRpcResult(res, id, { tools: TELRA_BUS_TOOLS });
      return;
    }

    if (msg.method === "tools/call") {
      const rawName = params.name;
      const tool = typeof rawName === "string" ? TELRA_BUS_TOOLS_BY_NAME.get(rawName) : undefined;
      if (!tool) {
        const displayName = typeof rawName === "string" ? rawName : String(rawName ?? "");
        sendJsonRpcError(res, id, -32602, `Unknown tool: ${displayName}`);
        return;
      }
      await this.handleToolCall(res, id, callerWorkerId, tool, params.arguments);
      return;
    }

    sendJsonRpcError(res, id, -32601, `Method not found: ${String(msg.method)}`);
  }

  async start(): Promise<string> {
    if (this.server) return this.url;

    const server = http.createServer(async (req, res) => {
      if (!isAllowedOrigin(req, `http://127.0.0.1:${this.port}`)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32000, message: "Forbidden: invalid Origin" },
          }),
        );
        return;
      }

      if (req.url !== "/mcp") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }

      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "application/json", Allow: "POST" });
        res.end(JSON.stringify({ error: "Method not allowed" }));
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
        rawBody = await readRequestBody(req);
      } catch (err) {
        if (err instanceof WorkerError && err.code === "PAYLOAD_TOO_LARGE") {
          res.writeHead(err.statusCode, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: INVALID_REQUEST, message: err.message },
            }),
          );
          return;
        }
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid request body" }));
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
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

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: INVALID_REQUEST, message: "Invalid Request" },
          }),
        );
        return;
      }

      const msg = parsed as { id?: string | number | null; method?: unknown; params?: unknown };

      if (!Object.hasOwn(msg, "id") || msg.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }

      try {
        await this.dispatch(res, msg.id, callerWorkerId, msg);
      } catch (err) {
        // One bad request must not take the daemon down with it.
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`telra_bus request failed: ${message}\n`);
        sendJsonRpcError(res, msg.id, INTERNAL_ERROR, message);
      }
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

function isAllowedOrigin(req: http.IncomingMessage, expectedOrigin: string): boolean {
  const origins: string[] = [];
  for (let i = 0; i < req.rawHeaders.length - 1; i += 2) {
    if (req.rawHeaders[i]?.toLowerCase() === "origin") {
      origins.push(req.rawHeaders[i + 1] ?? "");
    }
  }
  if (origins.length === 0) return true;
  if (origins.length > 1) return false;
  const origin = origins[0] ?? "";
  return origin.length > 0 && origin.toLowerCase() === expectedOrigin;
}
