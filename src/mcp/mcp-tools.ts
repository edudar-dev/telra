import { agentProfile } from "../acp/agent-profile.ts";
import type { Host } from "../daemon/host.ts";
import type { ClientAccess } from "./client-access.ts";
import { indexToolsByName, type JsonSchemaProperty, type ToolDefinition } from "./mcp-schema.ts";
import {
  CLOSE_OUTPUT,
  FOLLOW_UP_OUTPUT,
  LIST_OUTPUT,
  PANE_OUTPUT,
  RESULT_OUTPUT,
  SPAWN_OR_PANE_OUTPUT,
} from "./tool-outputs.ts";
import {
  DRIVES_AGENT,
  FOLLOW_UP_PROMPT_PROP,
  INTERRUPT_PROP,
  READS_STATE,
  REMOVES_STATE,
  WORKER_ID_PROP,
} from "./tool-properties.ts";
import { AUX_PANE_TAB_KEY, AUX_PANE_TITLE, UI_RESOURCE_URI } from "../types.ts";

export const PANE_META = {
  ui: { resourceUri: UI_RESOURCE_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      {
        type: "aux_pane",
        title: AUX_PANE_TITLE,
        tabKey: AUX_PANE_TAB_KEY,
        hideFloatingComposer: true,
      },
    ],
  },
};

export const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

export const SIDEBAR_RESOURCE_META = {
  ui: {
    prefersBorder: false,
    csp: {
      resourceDomains: ["https://fonts.googleapis.com", "https://fonts.gstatic.com"],
    },
  },
};

export const CONVERSATION_ID_PROP: JsonSchemaProperty = {
  type: "string",
  description: "Conversation ID for this worker. The calling conversation takes precedence.",
};

export const TOOLS: ToolDefinition[] = [
  {
    name: "spawn_worker",
    title: "Spawn Worker",
    description: `Spawn an isolated worker session tied to the current conversation with optional agent role loading and exact model, thought_level (effort), and mode settings. Non-blocking; returns { worker_id, name, conversation_id, session_id, status, warnings } and opens/refreshes the Telra sidebar. In the prompt, ask the worker to send its final handoff and blockers with post_message(recipient="main") (preferred) or @main outside code blocks and backticks: either wakes a running telra-ctl wait, or else an open Telra sidebar forwards it to the main chat.`,
    annotations: DRIVES_AGENT,
    outputSchema: SPAWN_OR_PANE_OUTPUT,
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        agent: {
          type: "string",
          description: `Optional agent role name resolved from <TELRA_AGENTS_DIR|~/${agentProfile().roleDirectory}>/<agent>.md (frontmatter stripped and prepended to the initial prompt).`,
        },
        name: {
          type: "string",
          description:
            "Short human-readable worker name (auto-disambiguated with -2, -3, ... if an active worker in the same conversation already uses it; defaults to agent when omitted).",
        },
        prompt: { type: "string", description: "Initial task prompt for the worker." },
        cwd: { type: "string", description: "Working directory for the worker session." },
        model: { type: "string", description: "Model ID (applied first)." },
        thought_level: {
          type: "string",
          description: "Reasoning effort level (applied second, e.g. low, medium, high).",
        },
        mode: {
          type: "string",
          enum: [...agentProfile("antigravity").modes],
          description: "Execution mode (applied third).",
        },
      },
      additionalProperties: false,
    },
    _meta: PANE_META,
  },
  {
    name: "follow_up_worker",
    title: "Follow Up Worker",
    description:
      "Send a follow-up prompt to an existing worker in the current conversation. Non-blocking immediate ACK. If the worker is running and interrupt is false, steers mid-turn; if interrupt is true, cancels the active turn first.",
    annotations: DRIVES_AGENT,
    outputSchema: FOLLOW_UP_OUTPUT,
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: WORKER_ID_PROP,
        prompt: FOLLOW_UP_PROMPT_PROP,
        interrupt: INTERRUPT_PROP,
      },
      required: ["worker_id", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "list_workers",
    title: "List Workers",
    description:
      "List compact status summaries for active and recent worker sessions started from the current conversation.",
    annotations: READS_STATE,
    outputSchema: LIST_OUTPUT,
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_worker_result",
    title: "Get Worker Result",
    description:
      "Fetch a worker's latest turn assistant text (in-progress text while running, or all turns joined with blank lines when all_turns is true), modified files/tool summary, and error/warning state without dumping raw streaming logs.",
    annotations: READS_STATE,
    outputSchema: RESULT_OUTPUT,
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: WORKER_ID_PROP,
        tail_lines: {
          type: "integer",
          minimum: 1,
          description: "Optional maximum trailing lines of final_message to return.",
        },
        all_turns: {
          type: "boolean",
          default: false,
          description:
            "Optional. When true, return assistant text from all turns joined with blank lines instead of only the latest turn.",
        },
      },
      required: ["worker_id"],
      additionalProperties: false,
    },
  },
  {
    name: "close_worker",
    title: "Close Worker",
    description:
      "Cancel and close/archive a worker session in the current conversation and hide it from the sidebar.",
    annotations: REMOVES_STATE,
    outputSchema: CLOSE_OUTPUT,
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: WORKER_ID_PROP,
      },
      required: ["worker_id"],
      additionalProperties: false,
    },
  },
  {
    name: "open_workers_pane",
    title: "Telra",
    description:
      "Open or focus the Telra sidebar for the current conversation without spawning a worker.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    outputSchema: PANE_OUTPUT,
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
      },
      additionalProperties: false,
    },
    _meta: PANE_META,
  },
  // --- App-only tools (invisible to main agent) ---
  {
    name: "poll_events",
    title: "Poll Worker Events",
    description:
      "App-only cursor-based delta fetch returning worker summaries and a size-bounded page of new events (sets has_more when more pages remain).",
    // Remembers the active worker, so it is not read-only.
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: {
          type: "string",
          description: "Worker whose events to fetch; defaults to the active worker.",
        },
        since_seq: {
          type: "integer",
          minimum: 0,
          default: 0,
          description:
            "Return only events after this sequence number; ignored unless worker_id is given.",
        },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "steer_worker",
    title: "Steer Worker",
    description: "App-only non-blocking mid-turn concurrent session/prompt steer.",
    annotations: DRIVES_AGENT,
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: WORKER_ID_PROP,
        prompt: FOLLOW_UP_PROMPT_PROP,
        deny_pending_and_steer: {
          type: "boolean",
          default: false,
          description: "When true, deny open permission requests before steering.",
        },
      },
      required: ["worker_id", "prompt"],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "interrupt_worker",
    title: "Interrupt Worker",
    description: "App-only cancel current turn and optionally dispatch a replacement prompt.",
    annotations: DRIVES_AGENT,
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: WORKER_ID_PROP,
        prompt: {
          type: "string",
          description: "Replacement prompt to send once the turn is cancelled.",
        },
      },
      required: ["worker_id"],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "resolve_permission",
    title: "Resolve Permission",
    description: "App-only handler to approve or deny a pending session/request_permission call.",
    annotations: DRIVES_AGENT,
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: WORKER_ID_PROP,
        request_id: {
          type: ["string", "number"],
          minLength: 1,
          description: "ID of the pending permission request, as reported by poll_events.",
        },
        decision: {
          type: "string",
          minLength: 1,
          description: "allow, allow_always, allow_worker, deny, cancel, or optionId",
        },
        rule_command: {
          type: "string",
          description:
            "With allow_worker on a shell command: its leading words, to also approve commands starting with them.",
        },
      },
      required: ["worker_id", "request_id", "decision"],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "set_worker_config",
    title: "Set Worker Config",
    description: "App-only config update applied strictly in model -> thought_level -> mode order.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: WORKER_ID_PROP,
        model: {
          type: "string",
          description: "Model ID (applied first).",
        },
        thought_level: {
          type: "string",
          description: "Reasoning effort level (applied second).",
        },
        mode: {
          type: "string",
          enum: [...agentProfile("antigravity").modes],
          description: "Execution mode (applied third).",
        },
      },
      required: ["worker_id"],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "ack_main_messages",
    title: "Acknowledge Main Messages",
    description:
      "App-only action to remove delivered main_inbox messages for the owning conversation after ui/message succeeds.",
    annotations: REMOVES_STATE,
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        message_ids: {
          type: "array",
          items: { type: "string", minLength: 1 },
          description: "IDs of main_inbox messages successfully forwarded via ui/message.",
        },
      },
      required: ["message_ids"],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
];

/** Keep the links legible at tab size without the plugin listing's colored tile. */
function paneIcon(theme: "light" | "dark") {
  const ink = theme === "light" ? "#000" : "#fff";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="${ink}">
    <path d="M7.5 6.5 9 5.8 M6 11.5 9.2 15 M12 8v6 M18 11.5 14.8 15"
      stroke="${ink}" stroke-width="1.7"/>
    <circle cx="4" cy="8.5" r="2.25"/>
    <circle cx="12" cy="4.5" r="2.25"/>
    <circle cx="20" cy="8.5" r="2.25"/>
    <circle cx="12" cy="18.5" r="3.5"/>
  </svg>`;
  return {
    theme,
    src: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
    mimeType: "image/svg+xml",
    sizes: ["any"],
  };
}

const CODEX_TOOLS = TOOLS.map((tool) => {
  if (tool.name === "spawn_worker" || tool.name === "set_worker_config") {
    const properties = {
      ...tool.inputSchema.properties,
      mode: { type: "string" as const, enum: [...agentProfile("codex").modes] },
    };
    tool = { ...tool, inputSchema: { ...tool.inputSchema, properties } };
  }
  if (tool.name === "open_workers_pane") {
    return {
      ...tool,
      icons: [paneIcon("light"), paneIcon("dark")],
      _meta: { ui: PANE_META.ui, "openai/ui": { entrypoints: [{ type: "thread" }] } },
    };
  }
  if (tool.name === "spawn_worker") {
    return {
      ...tool,
      description:
        'Start a Codex worker in this thread. Ask it to send its handoff via post_message(recipient="main"). Use open_workers_pane to watch it. Defaults to read-only.',
      inputSchema: { ...tool.inputSchema, required: ["prompt"] },
      _meta: undefined,
    };
  }
  return tool;
});

export const TOOLS_BY_NAME = indexToolsByName(TOOLS);

/** Select the host's pane entrypoints without changing tool visibility. */
export function toolsFor(access: ClientAccess, host: Host = "antigravity"): ToolDefinition[] {
  const tools = host === "codex" ? CODEX_TOOLS : TOOLS;
  switch (access) {
    case "sidebar-host":
      return tools;
    case "plain":
      return tools.filter((tool) => tool._meta !== APP_ONLY_META);
    case "worker":
      return [];
  }
}
