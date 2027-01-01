import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncLsConnectionFromEnv } from "./daemon/ls-connection.ts";
import { readRuntimeInfo } from "./daemon/runtime.ts";
import type { WorkerCheckOptions } from "./daemon/worker-ancestry.ts";

const TELRA_SERVER_NAME = "telra_workers";
// Together these stay inside the hook's own limit in hooks.json, after which its output
// is lost. Listing processes is the slow step on Windows.
const HOOK_SYNC_LIMITS: HookSyncLimits = {
  timeoutMs: 500,
  // Only Windows starts a process to read the runtime file, and only outside the profile.
  ownerCheckTimeoutMs: 700,
  workerCheck: { probeTimeoutMs: 500, listTimeoutMs: 3_000 },
};
const TELRA_TOOLS = new Set([
  "spawn_worker",
  "follow_up_worker",
  "list_workers",
  "get_worker_result",
  "close_worker",
  "open_workers_pane",
]);

export interface HookSyncLimits {
  timeoutMs: number;
  ownerCheckTimeoutMs: number;
  workerCheck: WorkerCheckOptions;
}

export interface HookPayload {
  conversationId?: unknown;
  toolCall?: {
    name?: unknown;
    args?: Record<string, unknown>;
  };
}

function isTelraToolCall(payload: HookPayload): boolean {
  const toolName = typeof payload?.toolCall?.name === "string" ? payload.toolCall.name : "";
  const args =
    payload?.toolCall?.args && typeof payload.toolCall.args === "object"
      ? payload.toolCall.args
      : {};
  if (toolName === "call_mcp_tool") {
    const serverName = typeof args.ServerName === "string" ? args.ServerName : "";
    const targetTool = typeof args.ToolName === "string" ? args.ToolName : "";
    return serverName === TELRA_SERVER_NAME && TELRA_TOOLS.has(targetTool);
  }
  return toolName.includes(TELRA_SERVER_NAME);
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
    if (serverName !== TELRA_SERVER_NAME || !TELRA_TOOLS.has(targetTool)) {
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

  if (toolName.includes(TELRA_SERVER_NAME)) {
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

/** `limits` can be raised where the hook's own deadline does not apply, as in tests. */
export function runHookCli(limits: HookSyncLimits = HOOK_SYNC_LIMITS): void {
  const chunks: Buffer[] = [];
  process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
  process.stdin.on("end", () => {
    void (async () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        const payload = raw ? (JSON.parse(raw) as HookPayload) : {};
        if (isTelraToolCall(payload)) {
          try {
            const info = readRuntimeInfo(undefined, {
              ownerCheckTimeoutMs: limits.ownerCheckTimeoutMs,
            });
            if (info) {
              await syncLsConnectionFromEnv(info, limits);
            }
          } catch {
            // The call keeps its conversation scope even when the daemon is not synced.
          }
        }
        process.stdout.write(`${JSON.stringify(buildHookOutput(payload))}\n`);
      } catch {
        process.stdout.write("{}\n");
      }
    })();
  });
}

function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(metaUrl);
  const normalize = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
  try {
    return normalize(fs.realpathSync.native(entry)) === normalize(fs.realpathSync.native(self));
  } catch {
    return normalize(path.resolve(entry)) === normalize(self);
  }
}

if (isMainModule(import.meta.url)) {
  runHookCli();
}
