import { agentProfile, type ConfigOptionKey } from "./acp/agent-profile.ts";
import type { Host } from "./daemon/host.ts";

export {
  CONFIG_OPTION_ORDER,
  VALID_MODES,
  type WorkerMode,
  type ConfigOptionKey,
} from "./acp/agent-profile.ts";

export const UI_RESOURCE_URI = "ui://telra/sidebar.html";
export const UI_MIME_TYPE = "text/html;profile=mcp-app";
export const AUX_PANE_TITLE = "Telra";
export const AUX_PANE_TAB_KEY = "resourceUri";

export const DEFAULT_MAX_SPAWN_DEPTH = 2;
export const DEFAULT_MAX_AUTO_MENTION_HOPS = 10;
export const DEFAULT_ACP_REQUEST_TIMEOUT_MS = 30_000;

// Applied to each bulky event field as the event is recorded.
export const MAX_EVENT_FIELD_BYTES = 32 * 1024;
// Stay well below Antigravity's 1 MiB limit on persisted MCP tool results.
export const MAX_TOOL_RESULT_BYTES = 256 * 1024;
export const MAX_POLL_EVENTS_BYTES = 192 * 1024;
export const MAX_POLL_MESSAGES_BYTES = 48 * 1024;
// Smaller than an event field because several requests can be open in one poll.
export const MAX_PERMISSION_TITLE_BYTES = 8 * 1024;

// The largest body the daemon or telra_bus accepts; a prompt is far smaller.
export const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

// What a closed worker retains for get_worker_result, and how many are retained.
export const MAX_CLOSED_WORKER_ENTRIES = 100;
export const DEFAULT_MAX_CLOSED_WORKERS = 100;

export const VALID_WAIT_MODES = ["any", "until_message", "all_idle"] as const;
export type WaitMode = (typeof VALID_WAIT_MODES)[number];

// What `wait_for_workers` waits for and how long; `until_message` is for `main`'s waiters.
export const BUS_WAIT_MODES = ["any", "all_idle"] as const;
export type BusWaitMode = (typeof BUS_WAIT_MODES)[number];
export const DEFAULT_BUS_WAIT_TIMEOUT_SEC = 60;
export const MAX_BUS_WAIT_TIMEOUT_SEC = 600;
export const BUS_WAIT_REASONS = [
  "settled",
  "worker_error",
  "no_workers",
  "cancelled",
  "timeout",
] as const;
export type BusWaitReason = (typeof BUS_WAIT_REASONS)[number];

export const WORKER_STATUSES = [
  "starting",
  "running",
  "steering",
  "needs_permission",
  "idle",
  "error",
  "closed",
] as const;
export type WorkerStatus = (typeof WORKER_STATUSES)[number];

export type WorkerEventType =
  | "status"
  | "assistant_chunk"
  | "thought_chunk"
  | "tool_call"
  | "tool_call_update"
  | "diff"
  | "user_prompt"
  | "user_steer"
  | "user_steer_applied"
  | "permission_request"
  | "permission_resolved"
  | "config_updated"
  | "warning"
  | "error"
  | "peer_message"
  | "peer_message_updated";

export interface WorkerEvent {
  seq: number;
  ts: string;
  type: WorkerEventType;
  text?: string;
  status?: string;
  prompt_id?: string;
  target_seq?: number;
  tool_call_id?: string;
  title?: string;
  kind?: string;
  path?: string;
  old_text?: string;
  new_text?: string;
  raw_input?: unknown;
  raw_output?: unknown;
  request_id?: string | number;
  options?: PermissionOption[];
  decision?: string;
  config_key?: string;
  config_value?: string;
  sender?: string;
  recipient?: string;
  worker_status?: WorkerStatus;
}

export interface PermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

/** A shell command or MCP tool that one worker can be trusted with. */
export type PermissionTarget =
  | { kind: "command"; command: string; cwd?: string }
  | { kind: "tool"; server: string; tool: string };

export interface PendingPermissionSummary {
  request_id: string | number;
  tool_call_id?: string;
  title?: string;
  options: PermissionOption[];
  /** Present when the request can be answered with `allow_worker`. */
  worker_rule?: PermissionTarget;
  ts: string;
}

export interface ContextUsage {
  used: number;
  size: number;
}

export interface SessionChoice {
  value: string;
  name: string;
  group?: string;
}

export type SessionChoices = Partial<Record<ConfigOptionKey, SessionChoice[]>>;

export interface WorkerSummary {
  config_options?: SessionChoices;
  worker_id: string;
  conversation_id: string;
  parent_worker_id?: string;
  depth: number;
  name: string;
  cwd: string;
  session_id: string;
  model: string;
  thought_level: string;
  mode: string;
  status: WorkerStatus;
  in_flight_prompts: number;
  pending_permissions: number;
  last_seq: number;
  unread_main_messages: number;
  context_usage?: ContextUsage;
  warnings: string[];
  error?: string;
  created_at: string;
  updated_at: string;
}

export interface CompactWorkerSummary {
  worker_id: string;
  conversation_id: string;
  parent_worker_id?: string;
  depth: number;
  name: string;
  model: string;
  thought_level: string;
  mode: string;
  status: WorkerStatus;
  pending_permissions: number;
  last_seq: number;
}

export interface BusWaitInput {
  mode?: BusWaitMode;
  worker_ids?: string[];
  timeout_seconds?: number;
}

export interface BusWaitResult {
  reason: BusWaitReason;
  /** The worker whose change ended the wait, when one did. */
  worker_id?: string;
  workers: CompactWorkerSummary[];
}

export interface WorkerConfigInput {
  model?: string;
  thought_level?: string;
  mode?: string;
}

export interface SpawnWorkerInput extends WorkerConfigInput {
  conversation_id?: string;
  parent_worker_id?: string;
  agent?: string;
  name?: string;
  prompt: string;
  cwd?: string;
}

export interface SpawnWorkerResult {
  worker_id: string;
  name: string;
  conversation_id: string;
  parent_worker_id?: string;
  session_id: string;
  depth: number;
  status: WorkerStatus;
  warnings: string[];
}

export const FOLLOW_UP_MODES = ["interrupt", "steer", "prompt"] as const;

export interface FollowUpWorkerResult {
  worker_id: string;
  status: WorkerStatus;
  mode: (typeof FOLLOW_UP_MODES)[number];
  seq: number;
}

export interface CloseWorkerResult {
  worker_id: string;
  status: WorkerStatus;
}

export interface CloseConversationResult {
  conversation_id: string;
  closed_worker_ids: string[];
  removed_messages: number;
}

export interface MainInboxMessage {
  id: string;
  conversation_id: string;
  sender: string;
  sender_name?: string;
  body: string;
  ts: string;
  delivered_to_waiter?: boolean;
}

export interface AckMainMessagesResult {
  acked_ids: string[];
  remaining: number;
}

export const POST_MESSAGE_DELIVERIES = [
  "main_inbox",
  "immediate",
  "queued",
  "recipient_not_found",
  "ambiguous_recipient",
  "recipient_closed",
  "recipient_more_permissive",
] as const;
export type PostMessageDelivery = (typeof POST_MESSAGE_DELIVERIES)[number];

export interface PostMessageResult {
  ok: boolean;
  delivered: PostMessageDelivery;
  message_id: string;
  resolved_worker_id?: string;
  resolved_name?: string;
  candidates?: Array<{ worker_id: string; name: string }>;
  /** Why the message was refused. */
  message?: string;
}

export interface ConversationSummary {
  conversation_id: string;
  worker_count: number;
  active_count: number;
  pending_permissions: number;
  worker_names: string[];
  last_activity_at: string;
}

export interface DiagnosticsMeta {
  mcp_version?: string;
  daemon_version?: string;
  daemon_ok?: boolean;
  daemon_pid?: number;
  daemon_started_at?: string;
}

export interface PaneSummaryResult {
  conversation_id: string | null;
  workers: WorkerSummary[];
  active_worker_id: string | null;
  available_conversations?: ConversationSummary[];
  focus_seq?: number;
  focus_conversation_id?: string | null;
  diagnostics?: DiagnosticsMeta;
}

export interface PollEventsResult {
  conversation_id: string | null;
  workers: WorkerSummary[];
  active_worker_id: string | null;
  events: WorkerEvent[];
  pending_permissions: PendingPermissionSummary[];
  next_seq: number;
  has_more?: boolean;
  main_messages: MainInboxMessage[];
  available_conversations?: ConversationSummary[];
  focus_seq?: number;
  focus_conversation_id?: string | null;
  diagnostics?: DiagnosticsMeta;
}

export interface WorkerResultPayload {
  worker_id: string;
  conversation_id: string;
  parent_worker_id?: string;
  depth: number;
  name: string;
  status: WorkerStatus;
  model: string;
  thought_level: string;
  mode: string;
  final_message: string;
  modified_files: string[];
  tool_summary: { tool_call_id: string; title: string; status: string }[];
  warnings: string[];
  error?: string;
  last_seq: number;
  main_messages: MainInboxMessage[];
}

export interface RuntimeInfo {
  /** Older daemons predate host selection and belong to Antigravity. */
  telraHost?: Host;
  transport: "unix" | "tcp";
  socketPath?: string;
  host?: string;
  port?: number;
  token: string;
  pid: number;
  startedAt: string;
  processPerSession: boolean;
}

export class WorkerError extends Error {
  code: string;
  details?: Record<string, unknown>;
  statusCode: number;

  constructor(code: string, message: string, details?: Record<string, unknown>, statusCode = 409) {
    super(message);
    this.name = "WorkerError";
    this.code = code;
    this.details = details;
    this.statusCode = statusCode;
  }

  toJSON(): { error: { code: string; message: string; details?: Record<string, unknown> } } {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export function normalizeConversationId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function extractOrderedConfigEntries(
  input: WorkerConfigInput,
): Array<[ConfigOptionKey, string]> {
  const ordered: Array<[ConfigOptionKey, string]> = [];
  for (const key of agentProfile().configOrder) {
    const val = input[key];
    if (typeof val === "string" && val.trim().length > 0) {
      ordered.push([key, val.trim()]);
    }
  }
  return ordered;
}
