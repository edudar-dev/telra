// Which `session/request_permission` requests are a worker's own telra_bus calls.

import crypto from "node:crypto";
import { agentProfile } from "../acp/agent-profile.ts";
import { TELRA_BUS_TOOLS_BY_NAME } from "./bus-tools.ts";

const SERVER_NAME_SUFFIX_BYTES = 8;

/**
 * The agent renames a server whose name is already taken, by another session of the same
 * process or by a configured server. A random name keeps the one declared, which
 * then identifies the worker's own server.
 */
export function newBusServerName(): string {
  return `telra_bus_${crypto.randomBytes(SERVER_NAME_SUFFIX_BYTES).toString("hex")}`;
}

/**
 * The bus tool a permission request is for, when it is a call to the server named
 * `serverName`.
 */
export function busToolOfPermission(
  params: Record<string, unknown>,
  serverName: string,
): string | undefined {
  const call = agentProfile().permissionCall(params);
  if (call?.kind !== "tool" || call.server !== serverName) return undefined;
  const tool = call.tool;
  return typeof tool === "string" && TELRA_BUS_TOOLS_BY_NAME.has(tool) ? tool : undefined;
}
