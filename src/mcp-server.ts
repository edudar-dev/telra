import { agentProfile } from "./acp/agent-profile.ts";
import readline from "node:readline";
import { parseHost } from "./daemon/host.ts";
import type { ToolDefinition } from "./mcp/mcp-schema.ts";
import { type ClientAccess, declaresUiSupport } from "./mcp/client-access.ts";
import { handleToolCall, toolError } from "./mcp/mcp-handlers.ts";
import {
  completeStatelessResult,
  negotiateProtocolVersion,
  readRequestEnvelope,
  type RpcError,
  STATELESS_PROTOCOL_VERSIONS,
  STDIO_PROTOCOL_VERSIONS,
} from "./mcp/mcp-protocol.ts";
import { SIDEBAR_RESOURCE_META, toolsFor } from "./mcp/mcp-tools.ts";
import { readSidebarHtml } from "./sidebar-html.ts";
import { UI_MIME_TYPE, UI_RESOURCE_URI } from "./types.ts";
import { VERSION } from "./version.ts";
import { isStartedByWorker } from "./daemon/worker-ancestry.ts";

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const HANDSHAKE_RESOURCE_NOT_FOUND = -32002;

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

// Running out of time leaves the server without tools for as long as it runs, and a loaded
// Windows machine can need more than 10 s to list its processes.
const WORKER_CHECK_LIST_TIMEOUT_MS = 20_000;
// Checked once, at startup, while whoever started this server is still running.
const servedToWorker = isStartedByWorker({ listTimeoutMs: WORKER_CHECK_LIST_TIMEOUT_MS });
// What `initialize` declared. Stateless requests declare it each time instead.
let handshakeUiSupported = false;

const SERVER_INFO = { name: "telra", version: VERSION };
const SERVER_CAPABILITIES = { tools: {}, resources: {} };

type Reply = { result: Record<string, unknown> } | { error: RpcError };

async function clientAccess(uiSupported: boolean): Promise<ClientAccess> {
  if (await servedToWorker) return "worker";
  return uiSupported ? "sidebar-host" : "plain";
}

function methodNotFound(method: string | undefined): Reply {
  return { error: { code: METHOD_NOT_FOUND, message: `Method not found: ${method}` } };
}

function listResources(access: ClientAccess): Reply {
  if (access === "worker") return { result: { resources: [] } };
  return {
    result: {
      resources: [
        {
          uri: UI_RESOURCE_URI,
          name: "Telra",
          description: `Single persistent aux_pane view for monitoring and steering ${agentProfile.name} workers.`,
          mimeType: UI_MIME_TYPE,
          _meta: SIDEBAR_RESOURCE_META,
        },
      ],
    },
  };
}

function readResource(
  params: Record<string, unknown>,
  access: ClientAccess,
  notFoundCode: number,
): Reply {
  const uri = String(params.uri ?? "");
  if (uri !== UI_RESOURCE_URI || access === "worker") {
    return { error: { code: notFoundCode, message: `Resource not found: ${uri}` } };
  }
  if ("error" in sidebarSnapshot) {
    const err = sidebarSnapshot.error;
    const message = err instanceof Error ? err.message : String(err);
    return { error: { code: INTERNAL_ERROR, message } };
  }
  return {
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
  };
}

/**
 * Clients check any `structuredContent` against the output schema, even on an error,
 * so a failure of a tool that declares one is reported as text alone.
 */
function conformingResult(
  tool: ToolDefinition,
  result: Awaited<ReturnType<typeof handleToolCall>>,
): Record<string, unknown> {
  if (!("isError" in result) || !tool.outputSchema) return result;
  return { isError: true, content: result.content };
}

async function callTool(params: Record<string, unknown>, access: ClientAccess): Promise<Reply> {
  const rawName = params.name;
  const tool = toolsFor(access).find((candidate) => candidate.name === rawName);
  if (!tool) {
    const displayName = typeof rawName === "string" ? rawName : String(rawName ?? "");
    return { error: { code: INVALID_PARAMS, message: `Unknown tool: ${displayName}` } };
  }
  const meta =
    params._meta && typeof params._meta === "object"
      ? (params._meta as Record<string, unknown>)
      : undefined;
  try {
    const result = await handleToolCall(tool.name, params.arguments, meta, access);
    return { result: conformingResult(tool, result) };
  } catch (err) {
    const failure = toolError({
      error: {
        code: "DAEMON_ERROR",
        message: err instanceof Error ? err.message : String(err),
      },
    });
    return { result: conformingResult(tool, failure) };
  }
}

/** The methods both kinds of client use. */
async function answerCommon(
  method: string | undefined,
  params: Record<string, unknown>,
  access: ClientAccess,
  resourceNotFoundCode: number,
): Promise<Reply> {
  switch (method) {
    case "tools/list":
      return { result: { tools: toolsFor(access) } };
    case "tools/call":
      return callTool(params, access);
    case "resources/list":
      return listResources(access);
    case "resources/read":
      return readResource(params, access, resourceNotFoundCode);
    default:
      return methodNotFound(method);
  }
}

async function answerHandshakeClient(
  method: string | undefined,
  params: Record<string, unknown>,
): Promise<Reply> {
  if (method === "initialize") {
    handshakeUiSupported = declaresUiSupport(params);
    const protocolVersion = negotiateProtocolVersion(
      params.protocolVersion,
      STDIO_PROTOCOL_VERSIONS,
    );
    return {
      result: { protocolVersion, capabilities: SERVER_CAPABILITIES, serverInfo: SERVER_INFO },
    };
  }
  if (method === "ping") return { result: {} };
  const access = await clientAccess(handshakeUiSupported);
  return answerCommon(method, params, access, HANDSHAKE_RESOURCE_NOT_FOUND);
}

async function answerStatelessClient(
  method: string,
  params: Record<string, unknown>,
  clientCapabilities: Record<string, unknown>,
): Promise<Reply> {
  const reply: Reply =
    method === "server/discover"
      ? {
          result: {
            supportedVersions: [...STATELESS_PROTOCOL_VERSIONS],
            capabilities: SERVER_CAPABILITIES,
          },
        }
      : await answerCommon(
          method,
          params,
          await clientAccess(declaresUiSupport({ capabilities: clientCapabilities })),
          INVALID_PARAMS,
        );
  if ("error" in reply) return reply;
  return { result: completeStatelessResult(method, reply.result, SERVER_INFO) };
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

  const envelope = readRequestEnvelope(method, params);
  let reply: Reply;
  if (envelope.era === "rejected") {
    reply = { error: envelope.error };
  } else if (envelope.era === "stateless") {
    reply = await answerStatelessClient(String(method), params, envelope.clientCapabilities);
  } else {
    reply = await answerHandshakeClient(method, params);
  }
  send({ jsonrpc: "2.0", id, ...reply });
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

parseHost(process.env.TELRA_HOST);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  void handleLine(trimmed);
});
