import crypto from "node:crypto";
import http from "node:http";
import { callBusTool, type BusConnection, type LoopbackMcpHandlers } from "./bus-tool-calls.ts";
import { readHttpEnvelope } from "./bus-protocol.ts";
import { TELRA_BUS_TOOLS, TELRA_BUS_TOOLS_BY_NAME } from "./bus-tools.ts";
import {
  completeStatelessResult,
  INVALID_PARAMS,
  negotiateProtocolVersion,
  type RpcError,
  STATELESS_PROTOCOL_VERSIONS,
  STREAMABLE_HTTP_PROTOCOL_VERSIONS,
} from "../mcp/mcp-protocol.ts";
import { readRequestBody } from "../request-body.ts";
import { WorkerError } from "../types.ts";
import { VERSION } from "../version.ts";

const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;
const NOT_FOUND = 404;
const SERVER_CAPABILITIES = { tools: {} };

type Reply = { result: object } | { error: RpcError };

function serverInfo(): { name: string; version: string } {
  return { name: "telra_bus", version: VERSION };
}

function methodNotFound(method: unknown): Reply {
  return { error: { code: METHOD_NOT_FOUND, message: `Method not found: ${String(method)}` } };
}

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
  error: RpcError,
  status = 200,
): void {
  if (res.headersSent || res.destroyed || res.writableEnded) {
    return;
  }
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id, error }));
}

function connectionOf(res: http.ServerResponse): BusConnection {
  return {
    isClosed: () => res.destroyed || res.writableEnded,
    onDisconnect: (listener) => {
      const onClose = () => {
        if (!res.writableEnded) listener();
      };
      res.on("close", onClose);
      return () => res.off("close", onClose);
    },
  };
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

  /** The methods both kinds of client use. Undefined when the caller has disconnected. */
  private async answerCommon(
    method: unknown,
    params: Record<string, unknown>,
    callerWorkerId: string,
    res: http.ServerResponse,
  ): Promise<Reply | undefined> {
    if (method === "tools/list") return { result: { tools: TELRA_BUS_TOOLS } };
    if (method !== "tools/call") return methodNotFound(method);
    const rawName = params.name;
    const tool = typeof rawName === "string" ? TELRA_BUS_TOOLS_BY_NAME.get(rawName) : undefined;
    if (!tool) {
      const displayName = typeof rawName === "string" ? rawName : String(rawName ?? "");
      return { error: { code: INVALID_PARAMS, message: `Unknown tool: ${displayName}` } };
    }
    const result = await callBusTool(tool, params.arguments, {
      handlers: this.handlers,
      callerWorkerId,
      connection: connectionOf(res),
    });
    return result && { result };
  }

  private async answerHandshakeClient(
    method: unknown,
    params: Record<string, unknown>,
    callerWorkerId: string,
    res: http.ServerResponse,
  ): Promise<Reply | undefined> {
    if (method === "initialize") {
      const protocolVersion = negotiateProtocolVersion(
        params.protocolVersion,
        STREAMABLE_HTTP_PROTOCOL_VERSIONS,
      );
      return {
        result: { protocolVersion, capabilities: SERVER_CAPABILITIES, serverInfo: serverInfo() },
      };
    }
    if (method === "ping") return { result: {} };
    return this.answerCommon(method, params, callerWorkerId, res);
  }

  private async answerStatelessClient(
    method: string,
    params: Record<string, unknown>,
    callerWorkerId: string,
    res: http.ServerResponse,
  ): Promise<Reply | undefined> {
    const reply: Reply | undefined =
      method === "server/discover"
        ? {
            result: {
              supportedVersions: [...STATELESS_PROTOCOL_VERSIONS],
              capabilities: SERVER_CAPABILITIES,
            },
          }
        : await this.answerCommon(method, params, callerWorkerId, res);
    if (!reply || "error" in reply) return reply;
    return { result: completeStatelessResult(method, { ...reply.result }, serverInfo()) };
  }

  private async dispatch(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    callerWorkerId: string,
    msg: { id?: string | number | null; method?: unknown; params?: unknown },
  ): Promise<void> {
    const id = msg.id ?? null;
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};
    const method = typeof msg.method === "string" ? msg.method : undefined;

    const envelope = readHttpEnvelope(method, params, req.headers);
    if (envelope.era === "rejected") {
      sendJsonRpcError(res, id, envelope.error, envelope.status);
      return;
    }
    const stateless = envelope.era === "stateless";
    const reply = stateless
      ? await this.answerStatelessClient(String(msg.method), params, callerWorkerId, res)
      : await this.answerHandshakeClient(msg.method, params, callerWorkerId, res);
    if (!reply) return;
    if ("result" in reply) {
      sendJsonRpcResult(res, id, reply.result);
      return;
    }
    // Stateless HTTP reports an unknown method in the status too.
    const unknownMethod = stateless && reply.error.code === METHOD_NOT_FOUND;
    sendJsonRpcError(res, id, reply.error, unknownMethod ? NOT_FOUND : 200);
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
        await this.dispatch(req, res, callerWorkerId, msg);
      } catch (err) {
        // One bad request must not take the daemon down with it.
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`telra_bus request failed: ${message}\n`);
        sendJsonRpcError(res, msg.id, { code: INTERNAL_ERROR, message });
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
