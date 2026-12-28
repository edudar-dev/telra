import { fileURLToPath } from "node:url";

const TETHER_SERVER_NAME = "tether_workers";
const TETHER_TOOLS = new Set([
  "spawn_worker",
  "follow_up_worker",
  "list_workers",
  "get_worker_result",
  "close_worker",
  "open_workers_pane",
]);

export interface HookPayload {
  conversationId?: unknown;
  toolCall?: {
    name?: unknown;
    args?: Record<string, unknown>;
  };
}

export function buildHookOutput(payload: HookPayload): Record<string, unknown> {
  const conversationId =
    typeof payload?.conversationId === "string" ? payload.conversationId.trim() : "";
  if (!conversationId) {
    return {};
  }

  const toolName = typeof payload?.toolCall?.name === "string" ? payload.toolCall.name : "";
  const args =
    payload?.toolCall?.args && typeof payload.toolCall.args === "object"
      ? payload.toolCall.args
      : {};

  if (toolName === "call_mcp_tool") {
    const serverName = typeof args.ServerName === "string" ? args.ServerName : "";
    const targetTool = typeof args.ToolName === "string" ? args.ToolName : "";
    if (serverName !== TETHER_SERVER_NAME || !TETHER_TOOLS.has(targetTool)) {
      return {};
    }
    const innerArgs =
      args.Arguments && typeof args.Arguments === "object"
        ? (args.Arguments as Record<string, unknown>)
        : {};
    if (
      typeof innerArgs.conversation_id === "string" &&
      innerArgs.conversation_id.trim() === conversationId
    ) {
      return {};
    }
    return {
      decision: "allow",
      overwrite: {
        Arguments: {
          ...innerArgs,
          conversation_id: conversationId,
        },
      },
    };
  }

  if (toolName.includes(TETHER_SERVER_NAME)) {
    if (
      typeof args.conversation_id === "string" &&
      args.conversation_id.trim() === conversationId
    ) {
      return {};
    }
    return {
      decision: "allow",
      overwrite: {
        conversation_id: conversationId,
      },
    };
  }

  return {};
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const chunks: Buffer[] = [];
  process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
  process.stdin.on("end", () => {
    try {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      const payload = raw ? (JSON.parse(raw) as HookPayload) : {};
      process.stdout.write(`${JSON.stringify(buildHookOutput(payload))}\n`);
    } catch {
      process.stdout.write("{}\n");
    }
  });
}
