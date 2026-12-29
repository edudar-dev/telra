import readline from "node:readline";
import { type ClientAccess, declaresUiSupport } from "./client-access.ts";
import { handleToolCall, toolError } from "./mcp-handlers.ts";
import { negotiateProtocolVersion, STDIO_PROTOCOL_VERSIONS } from "./mcp-protocol.ts";
import { SIDEBAR_RESOURCE_META, toolsFor } from "./mcp-tools.ts";
import { readSidebarHtml } from "./sidebar-html.ts";
import { UI_MIME_TYPE, UI_RESOURCE_URI } from "./types.ts";
import { VERSION } from "./version.ts";
import { isServedToWorker } from "./worker-ancestry.ts";

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const INTERNAL_ERROR = -32603;

interface RpcMessage {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
}

function send(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendError(id: string | number | null, code: number, message: string): void {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

// Snapshot the sidebar HTML once at startup so an in-memory server never mixes
// its own script wrapper with newer on-disk ui/ assets after a plugin update.
const sidebarSnapshot: { html: string } | { error: unknown } = (() => {
  try {
    return { html: readSidebarHtml() };
  } catch (error) {
    return { error };
  }
})();

// Checked once, at startup, while whoever started this server is still running.
const servedToWorker = isServedToWorker();
let uiSupported = false;

async function clientAccess(): Promise<ClientAccess> {
  if (await servedToWorker) return "worker";
  return uiSupported ? "sidebar-host" : "plain";
}

async function handleRequest(msg: RpcMessage): Promise<void> {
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
    uiSupported = declaresUiSupport(params);
    const protocolVersion = negotiateProtocolVersion(
      params.protocolVersion,
      STDIO_PROTOCOL_VERSIONS,
    );
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: "telra",
          version: VERSION,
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
      result: { tools: toolsFor(await clientAccess()) },
    });
    return;
  }

  if (method === "resources/list") {
    const hidden = (await clientAccess()) === "worker";
    send({
      jsonrpc: "2.0",
      id,
      result: {
        resources: hidden
          ? []
          : [
              {
                uri: UI_RESOURCE_URI,
                name: "Telra",
                description:
                  "Single persistent aux_pane view for monitoring and steering agy acp workers.",
                mimeType: UI_MIME_TYPE,
                _meta: SIDEBAR_RESOURCE_META,
              },
            ],
      },
    });
    return;
  }

  if (method === "resources/read") {
    const uri = String(params.uri ?? "");
    if (uri !== UI_RESOURCE_URI || (await clientAccess()) === "worker") {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32002, message: `Resource not found: ${uri}` },
      });
      return;
    }
    if ("error" in sidebarSnapshot) {
      const err = sidebarSnapshot.error;
      send({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        contents: [
          {
            uri: UI_RESOURCE_URI,
            mimeType: UI_MIME_TYPE,
            text: sidebarSnapshot.html,
            _meta: SIDEBAR_RESOURCE_META,
          },
        ],
      },
    });
    return;
  }

  if (method === "tools/call") {
    const rawName = params.name;
    const access = await clientAccess();
    if (typeof rawName !== "string" || !toolsFor(access).some((tool) => tool.name === rawName)) {
      const displayName = typeof rawName === "string" ? rawName : String(rawName ?? "");
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Unknown tool: ${displayName}` },
      });
      return;
    }
    const meta =
      params._meta && typeof params._meta === "object"
        ? (params._meta as Record<string, unknown>)
        : undefined;
    try {
      const result = await handleToolCall(rawName, params.arguments, meta, access);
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

async function handleLine(line: string): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    sendError(null, PARSE_ERROR, "Parse error");
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    sendError(null, INVALID_REQUEST, "Invalid Request");
    return;
  }
  const msg = parsed as RpcMessage;
  try {
    await handleRequest(msg);
  } catch (err) {
    // One bad request must not take the server down with it.
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Request failed: ${message}\n`);
    if (msg.id !== undefined) {
      sendError(msg.id, INTERNAL_ERROR, message);
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  void handleLine(trimmed);
});
