// The shapes of the results of the model-visible and worker-visible tools. They allow
// further properties, so that a server and a daemon of different versions keep working.

import type { OutputSchema, ToolOutputSchema } from "./mcp-schema.ts";
import {
  type CloseWorkerResult,
  type CompactWorkerSummary,
  type BusWaitResult,
  type ContextUsage,
  type ConversationSummary,
  type DiagnosticsMeta,
  type FollowUpWorkerResult,
  type MainInboxMessage,
  type PaneSummaryResult,
  type PostMessageResult,
  type SpawnWorkerResult,
  type WorkerResultPayload,
  type WorkerSummary,
  type SessionChoice,
  type SessionChoices,
  BUS_WAIT_REASONS,
  FOLLOW_UP_MODES,
  POST_MESSAGE_DELIVERIES,
  WORKER_STATUSES,
} from "../types.ts";

const STRING: OutputSchema = { type: "string" };
const INTEGER: OutputSchema = { type: "integer" };
const BOOLEAN: OutputSchema = { type: "boolean" };
const NULLABLE_STRING: OutputSchema = { type: ["string", "null"] };
const STATUS: OutputSchema = { type: "string", enum: WORKER_STATUSES };
const STRINGS = listOf(STRING);

function listOf(items: OutputSchema): OutputSchema {
  return { type: "array", items };
}

/** An object with a property for each field of `T`, all present unless named in `optional`. */
function objectOf<T>(
  properties: Record<keyof T & string, OutputSchema>,
  optional: readonly (keyof T & string)[] = [],
): ToolOutputSchema {
  const required = Object.keys(properties).filter((key) => !optional.some((name) => name === key));
  return { type: "object", properties, required };
}

const MAIN_MESSAGE = objectOf<MainInboxMessage>(
  {
    id: STRING,
    conversation_id: STRING,
    sender: STRING,
    sender_name: STRING,
    body: STRING,
    ts: STRING,
    delivered_to_waiter: BOOLEAN,
  },
  ["sender_name", "delivered_to_waiter"],
);

const COMPACT_WORKER = objectOf<CompactWorkerSummary>(
  {
    worker_id: STRING,
    conversation_id: STRING,
    parent_worker_id: STRING,
    depth: INTEGER,
    name: STRING,
    model: STRING,
    thought_level: STRING,
    mode: STRING,
    status: STATUS,
    pending_permissions: INTEGER,
    last_seq: INTEGER,
  },
  ["parent_worker_id"],
);

const CHOICES = listOf(
  objectOf<SessionChoice>({ value: STRING, name: STRING, group: STRING }, ["group"]),
);

const PANE_WORKER = objectOf<WorkerSummary>(
  {
    ...(COMPACT_WORKER.properties as Record<keyof CompactWorkerSummary, OutputSchema>),
    cwd: STRING,
    session_id: STRING,
    config_options: objectOf<SessionChoices>(
      { model: CHOICES, thought_level: CHOICES, mode: CHOICES },
      ["model", "thought_level", "mode"],
    ),
    in_flight_prompts: INTEGER,
    unread_main_messages: INTEGER,
    context_usage: objectOf<ContextUsage>({ used: INTEGER, size: INTEGER }),
    warnings: STRINGS,
    error: STRING,
    created_at: STRING,
    updated_at: STRING,
  },
  ["parent_worker_id", "context_usage", "error", "config_options"],
);

const CONVERSATION = objectOf<ConversationSummary>({
  conversation_id: STRING,
  worker_count: INTEGER,
  active_count: INTEGER,
  pending_permissions: INTEGER,
  worker_names: STRINGS,
  last_activity_at: STRING,
});

const DIAGNOSTICS = objectOf<DiagnosticsMeta>(
  {
    mcp_version: STRING,
    daemon_version: STRING,
    daemon_ok: BOOLEAN,
    daemon_pid: INTEGER,
    daemon_started_at: STRING,
  },
  ["mcp_version", "daemon_version", "daemon_ok", "daemon_pid", "daemon_started_at"],
);

export const PANE_OUTPUT = objectOf<PaneSummaryResult>(
  {
    conversation_id: NULLABLE_STRING,
    workers: listOf(PANE_WORKER),
    active_worker_id: NULLABLE_STRING,
    available_conversations: listOf(CONVERSATION),
    focus_seq: INTEGER,
    focus_conversation_id: NULLABLE_STRING,
    diagnostics: DIAGNOSTICS,
  },
  ["available_conversations", "focus_seq", "focus_conversation_id", "diagnostics"],
);

export const SPAWN_OUTPUT = objectOf<SpawnWorkerResult>(
  {
    worker_id: STRING,
    name: STRING,
    conversation_id: STRING,
    parent_worker_id: STRING,
    session_id: STRING,
    depth: INTEGER,
    status: STATUS,
    warnings: STRINGS,
  },
  ["parent_worker_id"],
);

/** With a prompt, the new worker and the pane; without one, the pane alone. */
export const SPAWN_OR_PANE_OUTPUT: ToolOutputSchema = {
  type: "object",
  properties: {
    ...SPAWN_OUTPUT.properties,
    ...PANE_OUTPUT.properties,
  },
  required: ["conversation_id"],
  anyOf: [{ required: SPAWN_OUTPUT.required ?? [] }, { required: ["workers", "active_worker_id"] }],
};

export const FOLLOW_UP_OUTPUT = objectOf<FollowUpWorkerResult>({
  worker_id: STRING,
  status: STATUS,
  mode: { type: "string", enum: FOLLOW_UP_MODES },
  seq: INTEGER,
});

export const LIST_OUTPUT = objectOf<{
  conversation_id: string | null;
  workers: CompactWorkerSummary[];
}>({
  conversation_id: NULLABLE_STRING,
  workers: listOf(COMPACT_WORKER),
});

export const WAIT_OUTPUT = objectOf<BusWaitResult>(
  {
    reason: { type: "string", enum: BUS_WAIT_REASONS },
    worker_id: STRING,
    workers: listOf(COMPACT_WORKER),
  },
  ["worker_id"],
);

export const RESULT_OUTPUT = objectOf<WorkerResultPayload>(
  {
    worker_id: STRING,
    conversation_id: STRING,
    parent_worker_id: STRING,
    depth: INTEGER,
    name: STRING,
    status: STATUS,
    model: STRING,
    thought_level: STRING,
    mode: STRING,
    final_message: STRING,
    modified_files: STRINGS,
    tool_summary: listOf(
      objectOf<WorkerResultPayload["tool_summary"][number]>({
        tool_call_id: STRING,
        title: STRING,
        status: STRING,
      }),
    ),
    warnings: STRINGS,
    error: STRING,
    last_seq: INTEGER,
    main_messages: listOf(MAIN_MESSAGE),
  },
  ["parent_worker_id", "error"],
);

export const CLOSE_OUTPUT = objectOf<CloseWorkerResult>({ worker_id: STRING, status: STATUS });

export const POST_MESSAGE_OUTPUT = objectOf<PostMessageResult>(
  {
    ok: BOOLEAN,
    delivered: { type: "string", enum: POST_MESSAGE_DELIVERIES },
    message_id: STRING,
    resolved_worker_id: STRING,
    resolved_name: STRING,
    candidates: listOf(
      objectOf<NonNullable<PostMessageResult["candidates"]>[number]>({
        worker_id: STRING,
        name: STRING,
      }),
    ),
    message: STRING,
  },
  ["resolved_worker_id", "resolved_name", "candidates", "message"],
);
