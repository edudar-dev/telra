// The shapes of the results of the worker-visible tools. They allow
// further properties, so that a server and a daemon of different versions keep working.

import type { OutputSchema, ToolOutputSchema } from "./mcp-schema.ts";
import {
  type CloseWorkerResult,
  type CompactWorkerSummary,
  type FollowUpWorkerResult,
  type MainInboxMessage,
  type PostMessageResult,
  type SpawnWorkerResult,
  type WorkerResultPayload,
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

export const SPAWN_OUTPUT = objectOf<SpawnWorkerResult>(
  {
    worker_id: STRING,
    name: STRING,
    conversation_id: STRING,
    parent_worker_id: STRING,
    depth: INTEGER,
    status: STATUS,
    warnings: STRINGS,
  },
  ["parent_worker_id"],
);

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
