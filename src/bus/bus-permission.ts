// Which `session/request_permission` requests are a worker's own telra_bus calls.

import crypto from "node:crypto";
import { TELRA_BUS_TOOLS_BY_NAME } from "./bus-tools.ts";

/** agy's own tool through which a model calls every MCP tool. */
const AGY_MCP_CALL_TOOL = "call_mcp_tool";
const SERVER_NAME_SUFFIX_BYTES = 8;

/**
 * agy renames a server whose name is already taken, by another session of the same
 * process or by a configured server. A random name keeps the one declared, which
 * then identifies the worker's own server.
 */
export function newBusServerName(): string {
  return `telra_bus_${crypto.randomBytes(SERVER_NAME_SUFFIX_BYTES).toString("hex")}`;
}

/**
 * The bus tool a permission request is for, when it is a call to the server named
 * `serverName`. Titles and command lines are the model's text, so only the fields
 * agy routes the call by are read.
 */
export function busToolOfPermission(
  params: Record<string, unknown>,
  serverName: string,
): string | undefined {
  const toolCall = params.toolCall as { name?: unknown; rawInput?: unknown } | null | undefined;
  if (toolCall?.name !== AGY_MCP_CALL_TOOL) return undefined;
  const input = toolCall.rawInput as
    | { ServerName?: unknown; ToolName?: unknown }
    | null
    | undefined;
  if (input?.ServerName !== serverName) return undefined;
  const tool = input.ToolName;
  return typeof tool === "string" && TELRA_BUS_TOOLS_BY_NAME.has(tool) ? tool : undefined;
}
