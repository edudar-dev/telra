// The worker CLI's conventions. Host integration and ACP transport live separately.
import { type Host, parseHost } from "../daemon/host.ts";
import { codexPermissionCall } from "./codex-approval.ts";
import type { AcpClient } from "./acp-client.ts";
import type { AcpClientOptions, AcpPromptResult, AcpRequestOptions } from "./acp-messages.ts";

export const CONFIG_OPTION_ORDER = ["model", "thought_level", "mode"] as const;
export type ConfigOptionKey = (typeof CONFIG_OPTION_ORDER)[number];

export const VALID_MODES = ["default", "accept-edits", "auto", "always-proceed", "plan"] as const;
const CODEX_MODES = ["read-only", "workspace-write", "agent", "agent-full-access"] as const;
export type WorkerMode = (typeof VALID_MODES)[number] | (typeof CODEX_MODES)[number];

const MODE_PERMISSIVENESS = {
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

const antigravity = {
  roleDirectory: ".gemini/config/agents",
  environment: {},
  daemonOnlyVariables: DAEMON_ONLY_VARIABLES,
  defaultMode: DEFAULT_WORKER_MODE,
  modeRanks: MODE_PERMISSIVENESS,
  modes: VALID_MODES,
  configOrder: CONFIG_OPTION_ORDER,
  configId(key: ConfigOptionKey): string {
    return key;
  },

  /** Resolve the worker executable and arguments for the daemon's host. */
  command(options: AcpClientOptions, env: NodeJS.ProcessEnv) {
    const command = options.command ?? env.AGY_ACP_BIN ?? "agy";
    if (options.args) return { command, args: [...options.args] };
    const args = ["acp"];
    if (options.sandbox !== false) args.push("--sandbox");
    if (options.processPerSession) args.push("--process-per-session");
    return { command, args };
  },

  /** Translate Telra's public key to the selected CLI's option ID. */
  setConfigOption(
    acp: AcpClient,
    params: { sessionId: string; key: ConfigOptionKey; value: string },
    options?: AcpRequestOptions,
  ) {
    return acp.setConfigOption(
      { sessionId: params.sessionId, configId: this.configId(params.key), value: params.value },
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

/** Select the worker CLI for this host. */
export function agentProfile(host: Host = parseHost(process.env.TELRA_HOST)) {
  return host === "codex" ? codex : antigravity;
}

const codex = {
  ...antigravity,
  roleDirectory: ".telra/agents",
  environment: {
    CODEX_PATH: "codex",
    INITIAL_AGENT_MODE: "read-only",
    CODEX_CONFIG: JSON.stringify({ features: { plugins: false, multi_agent: false } }),
  },
  daemonOnlyVariables: new Set([
    ...DAEMON_ONLY_VARIABLES,
    "CODEX_THREAD_ID",
    "CODEX_SESSION_ID",
    "CODEX_TOOL_CALL_ID",
    "CODEX_MCP_PARENT_PID",
    "CODEX_MCP_PARENT_BINDING",
    "CODEX_APP_TOOLS_PIPE_PATH",
    "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
    "TELRA_RUNTIME_DIR",
    "TELRA_STATE_DIR",
    "TELRA_HOST",
  ]),
  modes: CODEX_MODES,
  modeRanks: { "read-only": 0, "workspace-write": 1, agent: 2, "agent-full-access": 3 },
  defaultMode: "read-only" as const,

  steer(
    acp: AcpClient,
    params: { sessionId: string; text: string },
    beginFallback: () => Promise<AcpPromptResult>,
  ) {
    return acp.steerCodex(params, beginFallback);
  },

  configId(key: ConfigOptionKey) {
    return key === "thought_level" ? "reasoning_effort" : key;
  },

  permissionCall: codexPermissionCall,

  command(options: AcpClientOptions) {
    return { command: options.command ?? "codex-acp", args: [...(options.args ?? [])] };
  },
};
