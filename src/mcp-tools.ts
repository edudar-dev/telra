import { AUX_PANE_TAB_KEY, AUX_PANE_TITLE, UI_RESOURCE_URI } from "./types.ts";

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

export const CONVERSATION_ID_PROP = {
  type: "string",
  description:
    "Main agent conversation/session ID that owns this worker. Auto-injected by the Tether PreToolUse hook when omitted.",
};

export const TOOLS = [
  {
    name: "spawn_worker",
    title: "Spawn Worker",
    description:
      "Spawn an isolated agy acp worker session tied to the current conversation with optional agent role loading and exact model, thought_level (effort), and mode settings. Non-blocking; returns { worker_id, name, conversation_id, status, warnings } and opens/refreshes the Tether aux_pane sidebar.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        agent: {
          type: "string",
          description:
            "Optional agent role name resolved from <TETHER_AGENTS_DIR|~/.gemini/config/agents>/<agent>.md (frontmatter stripped and prepended to the initial prompt).",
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
          enum: ["default", "accept-edits", "auto", "always-proceed", "plan"],
          description: "Execution mode (applied third).",
        },
      },
    },
    _meta: PANE_META,
  },
  {
    name: "follow_up_worker",
    title: "Follow Up Worker",
    description:
      "Send a follow-up prompt to an existing worker in the current conversation. Non-blocking immediate ACK. If the worker is running and interrupt is false, steers mid-turn; if interrupt is true, cancels the active turn first.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
        prompt: { type: "string" },
        interrupt: { type: "boolean", default: false },
      },
      required: ["worker_id", "prompt"],
    },
  },
  {
    name: "list_workers",
    title: "List Workers",
    description:
      "List compact status summaries for active and recent worker sessions started from the current conversation.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
      },
    },
  },
  {
    name: "get_worker_result",
    title: "Get Worker Result",
    description:
      "Fetch a worker's final assistant message, modified files/tool summary, and error/warning state without dumping raw streaming logs.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
        tail_lines: {
          type: "number",
          description: "Optional maximum trailing lines of final_message to return.",
        },
      },
      required: ["worker_id"],
    },
  },
  {
    name: "close_worker",
    title: "Close Worker",
    description:
      "Cancel and close/archive a worker session in the current conversation and hide it from the sidebar.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
      },
      required: ["worker_id"],
    },
  },
  {
    name: "open_workers_pane",
    title: "Tether",
    description:
      "Open or focus the persistent Tether aux_pane sidebar for the current conversation without spawning a worker.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
      },
    },
    _meta: PANE_META,
  },
  // --- App-only tools (invisible to main agent) ---
  {
    name: "poll_events",
    title: "Poll Worker Events",
    description: "App-only cursor-based delta fetch returning worker summaries and new events.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
        since_seq: { type: "number", default: 0 },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "steer_worker",
    title: "Steer Worker",
    description: "App-only non-blocking mid-turn concurrent session/prompt steer.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
        prompt: { type: "string" },
        deny_pending_and_steer: { type: "boolean", default: false },
      },
      required: ["worker_id", "prompt"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "interrupt_worker",
    title: "Interrupt Worker",
    description: "App-only cancel current turn and optionally dispatch a replacement prompt.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
        prompt: { type: "string" },
      },
      required: ["worker_id"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "resolve_permission",
    title: "Resolve Permission",
    description: "App-only handler to approve or deny a pending session/request_permission call.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
        request_id: { type: ["string", "number"] },
        decision: { type: "string", description: "allow, allow_always, deny, cancel, or optionId" },
      },
      required: ["worker_id", "request_id", "decision"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "set_worker_config",
    title: "Set Worker Config",
    description: "App-only config update applied strictly in model -> thought_level -> mode order.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        worker_id: { type: "string" },
        model: { type: "string" },
        thought_level: { type: "string" },
        mode: {
          type: "string",
          enum: ["default", "accept-edits", "auto", "always-proceed", "plan"],
        },
      },
      required: ["worker_id"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "ack_main_messages",
    title: "Acknowledge Main Messages",
    description:
      "App-only action to remove delivered main_inbox messages for the owning conversation after ui/message succeeds.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: CONVERSATION_ID_PROP,
        message_ids: {
          type: "array",
          items: { type: "string" },
          description: "IDs of main_inbox messages successfully forwarded via ui/message.",
        },
      },
      required: ["message_ids"],
    },
    _meta: APP_ONLY_META,
  },
];
