// The worker CLI's conventions. Host integration and ACP transport live separately.
import type { Host } from "../daemon/host.ts";
import type { AcpClient } from "./acp-client.ts";
import type { AcpClientOptions, AcpRequestOptions } from "./acp-messages.ts";

export const CONFIG_OPTION_ORDER = ["model", "thought_level", "mode"] as const;
export type ConfigOptionKey = (typeof CONFIG_OPTION_ORDER)[number];

export const VALID_MODES = ["default", "accept-edits", "auto", "always-proceed", "plan"] as const;
export type WorkerMode = (typeof VALID_MODES)[number];

const MODE_PERMISSIVENESS: Record<WorkerMode, number> = {
  plan: 0,
  default: 1,
  "accept-edits": 2,
  auto: 3,
  "always-proceed": 4,
};

const DEFAULT_WORKER_MODE: WorkerMode = "auto";

// Antigravity sets these for whatever launched the daemon. The first two let a command
// call its local service, which only the daemon may do; the third names the
// conversation that happened to start the daemon, which is wrong for any other.
const DAEMON_ONLY_VARIABLES = new Set([
  "ANTIGRAVITY_CSRF_TOKEN",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_CONVERSATION_ID",
]);

export const agentProfile = {
  name: "agy acp",
  roleDirectory: ".gemini/config/agents",
  daemonOnlyVariables: DAEMON_ONLY_VARIABLES,
  defaultMode: DEFAULT_WORKER_MODE,
  modeRanks: MODE_PERMISSIVENESS,
  modes: VALID_MODES,
  configOrder: CONFIG_OPTION_ORDER,

  /** Resolve the worker executable and arguments for the daemon's host. */
  command(host: Host, options: AcpClientOptions, env: NodeJS.ProcessEnv) {
    if (host !== "antigravity") throw new Error(`No worker profile for ${host}`);
    const command = options.command ?? env.AGY_ACP_BIN ?? "agy";
    if (options.args) return { command, args: [...options.args] };
    const args = ["acp"];
    if (options.sandbox !== false) args.push("--sandbox");
    if (options.processPerSession) args.push("--process-per-session");
    return { command, args };
  },

  /** The CLI uses the same option IDs as Telra's public configuration keys. */
  setConfigOption(
    acp: AcpClient,
    params: { sessionId: string; key: ConfigOptionKey; value: string },
    options?: AcpRequestOptions,
  ) {
    return acp.setConfigOption(
      { sessionId: params.sessionId, configId: params.key, value: params.value },
      options,
    );
  },

  /** A second prompt steers the running turn without cancelling the first. */
  steer(acp: AcpClient, params: { sessionId: string; text: string }) {
    return acp.prompt(params);
  },

  /** Use only the fields the CLI routes the call by. Titles are model text. */
  permissionCall(params: Record<string, unknown>) {
    const call = params.toolCall as { name?: unknown; rawInput?: unknown } | null | undefined;
    const input = (call?.rawInput ?? {}) as Record<string, unknown>;
    if (call?.name === "call_mcp_tool") {
      return { kind: "tool" as const, server: input.ServerName, tool: input.ToolName };
    }
    // Leaving the sandbox always needs a separate decision.
    if (call?.name === "run_command" && !input.BypassSandbox) {
      return { kind: "command" as const, command: input.CommandLine, cwd: input.Cwd };
    }
    return undefined;
  },
};
