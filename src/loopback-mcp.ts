import crypto from "node:crypto";
import http from "node:http";
import type { PostMessageResult } from "./types.ts";

export type PostMessageHandler = (
  senderWorkerId: string,
  recipient: string,
  body: string,
) => Promise<PostMessageResult> | PostMessageResult;

export class LoopbackMcpServer {
  private server: http.Server | null = null;
  private tokens = new Map<string, string>(); // token -> workerId
  private port = 0;
  private onPostMessage: PostMessageHandler;

  constructor(onPostMessage: PostMessageHandler) {
    this.onPostMessage = onPostMessage;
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
      const senderWorkerId = this.tokens.get(token);
      if (!senderWorkerId) {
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
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "tether_bus", version: "0.1.0" },
            },
          }),
        );
        return;
      }

      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }

      if (msg.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              tools: [
                {
                  name: "post_message",
                  description:
                    'Send a message to another worker (recipient=worker_id or worker name, with or without leading @) or to the main orchestrator inbox (recipient="main").',
                  inputSchema: {
                    type: "object",
                    properties: {
                      recipient: {
                        type: "string",
                        description:
                          'Target worker_id, worker name (with or without leading @), or "main"',
                      },
                      body: { type: "string", description: "Message text" },
                    },
                    required: ["recipient", "body"],
                  },
                },
              ],
            },
          }),
        );
        return;
      }

      if (msg.method === "tools/call") {
        const params = msg.params ?? {};
        const name = String(params.name ?? "");
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        if (name !== "post_message") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: `Unknown tool: ${name}` }],
              },
            }),
          );
          return;
        }
        const recipient = String(args.recipient ?? "").trim();
        const body = String(args.body ?? "");
        if (!recipient || !body) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: "recipient and body are required" }],
              },
            }),
          );
          return;
        }

        try {
          const outcome = await this.onPostMessage(senderWorkerId, recipient, body);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                ...(outcome.ok ? {} : { isError: true }),
                content: [{ type: "text", text: JSON.stringify(outcome) }],
                structuredContent: outcome,
              },
            }),
          );
        } catch (err) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
              },
            }),
          );
        }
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
