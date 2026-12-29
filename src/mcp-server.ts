import readline from "node:readline";
import { type ClientAccess, declaresUiSupport } from "./client-access.ts";
import { handleToolCall, toolError } from "./mcp-handlers.ts";
import { negotiateProtocolVersion, STDIO_PROTOCOL_VERSIONS } from "./mcp-protocol.ts";
import { SIDEBAR_RESOURCE_META, toolsFor } from "./mcp-tools.ts";
import { readSidebarHtml } from "./sidebar-html.ts";
import { UI_MIME_TYPE, UI_RESOURCE_URI } from "./types.ts";
import { VERSION } from "./version.ts";

function send(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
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

let uiSupported = false;

function clientAccess(): ClientAccess {
  return uiSupported ? "sidebar-host" : "plain";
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
      result: { tools: toolsFor(clientAccess()) },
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
    if (uri !== UI_RESOURCE_URI) {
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
    const access = clientAccess();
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
