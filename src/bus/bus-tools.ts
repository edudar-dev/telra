// The tools telra_bus offers to workers.

import { indexToolsByName, type ToolDefinition } from "../mcp/mcp-schema.ts";
import {
  CLOSE_OUTPUT,
  FOLLOW_UP_OUTPUT,
  LIST_OUTPUT,
  POST_MESSAGE_OUTPUT,
  RESULT_OUTPUT,
  SPAWN_OUTPUT,
} from "../mcp/tool-outputs.ts";
import {
  DRIVES_AGENT,
  FOLLOW_UP_PROMPT_PROP,
  INTERRUPT_PROP,
  READS_STATE,
  REMOVES_STATE,
  WORKER_ID_PROP,
} from "../mcp/tool-properties.ts";
import { VALID_MODES } from "../types.ts";

export const TELRA_BUS_TOOLS: ToolDefinition[] = [
  {
    name: "post_message",
    description:
      'Send a message to another worker in the current conversation (recipient=worker_id or worker name, with or without leading @) or to the main orchestrator inbox (recipient="main"). A message to "main" wakes a running telra-ctl wait, or else an open Telra sidebar forwards it to the main chat. If the main chat spawned you, send it your final handoff and any blocker; if another worker spawned you, send them to that worker instead. Prefer this tool to writing @main in your response, which is ignored inside code blocks and backticks. Refused for a worker in a more permissive mode than yours.',
    annotations: DRIVES_AGENT,
    outputSchema: POST_MESSAGE_OUTPUT,
    inputSchema: {
      type: "object",
      properties: {
        recipient: {
          type: "string",
          minLength: 1,
          description: 'Target worker_id, worker name (with or without leading @), or "main"',
        },
        body: { type: "string", minLength: 1, description: "Message text" },
      },
      required: ["recipient", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "spawn_worker",
    description:
      "Spawn a child agy acp worker session in the same conversation with optional agent role loading and exact model, thought_level (effort), and mode settings. Non-blocking; returns { worker_id, name, conversation_id, parent_worker_id, session_id, depth, status, warnings }.",
    annotations: DRIVES_AGENT,
    outputSchema: SPAWN_OUTPUT,
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          description:
            "Optional agent role name resolved from <TELRA_AGENTS_DIR|~/.gemini/config/agents>/<agent>.md (frontmatter stripped and prepended to the initial prompt).",
        },
        name: {
          type: "string",
          description:
            "Short human-readable worker name (auto-disambiguated with -2, -3, ... if an active worker in the same conversation already uses it; defaults to agent when omitted).",
        },
        prompt: {
          type: "string",
          minLength: 1,
          description: "Initial task prompt for the worker.",
        },
        cwd: {
          type: "string",
          description:
            "Working directory for the worker session: the caller's cwd (the default) or a directory below it.",
        },
        model: { type: "string", description: "Model ID (applied first)." },
        thought_level: {
          type: "string",
          description: "Reasoning effort level (applied second, e.g. low, medium, high).",
        },
        mode: {
          type: "string",
          enum: [...VALID_MODES],
          description:
            "Execution mode (applied third). Defaults to the caller's mode and cannot be more permissive than the caller's mode.",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "follow_up_worker",
    description:
      "Send a follow-up prompt to one of your child workers or their descendants, unless its mode is more permissive than yours. Non-blocking immediate ACK. If the worker is running and interrupt is false, steers mid-turn; if interrupt is true, cancels the active turn first.",
    annotations: DRIVES_AGENT,
    outputSchema: FOLLOW_UP_OUTPUT,
    inputSchema: {
      type: "object",
      properties: {
        worker_id: WORKER_ID_PROP,
        prompt: FOLLOW_UP_PROMPT_PROP,
        interrupt: INTERRUPT_PROP,
      },
      required: ["worker_id", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "get_worker_result",
    description:
      "Fetch a worker's latest turn assistant text (in-progress text while running, or all turns joined with blank lines when all_turns is true), modified files/tool summary, and error/warning state without dumping raw streaming logs.",
    annotations: READS_STATE,
    outputSchema: RESULT_OUTPUT,
    inputSchema: {
      type: "object",
      properties: {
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
    name: "list_workers",
    description:
      "List compact status summaries for active and recent worker sessions in the current conversation.",
    annotations: READS_STATE,
    outputSchema: LIST_OUTPUT,
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "close_worker",
    description: "Cancel and close/archive one of your child workers or their descendants.",
    annotations: REMOVES_STATE,
    outputSchema: CLOSE_OUTPUT,
    inputSchema: {
      type: "object",
      properties: {
        worker_id: WORKER_ID_PROP,
      },
      required: ["worker_id"],
      additionalProperties: false,
    },
  },
];

export const TELRA_BUS_TOOLS_BY_NAME = indexToolsByName(TELRA_BUS_TOOLS);
