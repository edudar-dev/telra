import type { WorkerRecord } from "../workers/worker-record.ts";
import { parseHost } from "../daemon/host.ts";

const correlated = Symbol("correlated MCP call");

/** Only a matched start event can supply a permission target. */
export function codexPermissionCall(params: Record<string, unknown>) {
  const target = (params as { [correlated]?: { server: string; tool: string } })[correlated];
  return target && { kind: "tool" as const, ...target };
}

/** Codex reports the routing fields on tool start and sends only the ID for approval. */
export function recordMcpCall(worker: WorkerRecord, update: Record<string, unknown>) {
  if (parseHost(process.env.TELRA_HOST) !== "codex") return;
  const id = update.toolCallId;
  if (typeof id !== "string" || !id || !worker.inFlightPrompts) return;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
  worker.mcpCalls.delete(id);
  if (update.sessionUpdate !== "tool_call" || update.kind !== "execute") return;
  if (update.status !== "in_progress" && update.status !== "pending") return;
  const meta = update._meta as { is_mcp_tool_call?: unknown };
  const input = update.rawInput as { server?: unknown; tool?: unknown };
  if (
    meta?.is_mcp_tool_call !== true ||
    typeof input?.server !== "string" ||
    typeof input?.tool !== "string"
  )
    return;
  worker.mcpCalls.set(id, { server: input.server, tool: input.tool });
}

/** Consume the current session's call once. A standalone elicitation has its own input. */
export function correlateApproval(worker: WorkerRecord, params: Record<string, unknown>) {
  if (parseHost(process.env.TELRA_HOST) !== "codex") return params;
  const call = params.toolCall as Record<string, unknown> | undefined;
  const id = call?.toolCallId;
  if (typeof id !== "string") return params;
  const target = worker.mcpCalls.get(id);
  worker.mcpCalls.delete(id);
  const meta = params._meta as { is_mcp_tool_approval?: unknown };
  if (
    !target ||
    meta?.is_mcp_tool_approval !== true ||
    call?.kind !== "execute" ||
    call.status !== "pending" ||
    call.rawInput !== undefined
  )
    return params;
  return {
    ...params,
    [correlated]: target,
    toolCall: { ...call, title: `${target.server}/${target.tool}` },
  };
}
