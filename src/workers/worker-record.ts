import type {
  ContextUsage,
  SessionChoices,
  PermissionOption,
  PermissionTarget,
  WorkerEvent,
  WorkerStatus,
} from "../types.ts";
import type { PermissionRule } from "./permission-rules.ts";

export interface PendingPermissionInternal {
  requestId: string | number;
  toolCallId?: string;
  title?: string;
  options: PermissionOption[];
  workerRule?: PermissionTarget;
  ts: string;
  resolve: (result: {
    outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
  }) => void;
}

export type ResolvedPeerRecipient =
  | { kind: "main" }
  | { kind: "worker"; worker: WorkerRecord }
  | {
      kind: "error";
      code: "recipient_not_found" | "ambiguous_recipient" | "recipient_closed";
      candidates?: Array<{ worker_id: string; name: string }>;
    };

export interface QueuedPeerMessage {
  sender: string;
  body: string;
  ts: string;
  autoMentionHopCount?: number;
  /** Absent for Telra's own notices, which any mode may receive. */
  senderMode?: string;
  /** Sender's `peer_message` event seq, updated when delivery completes or is blocked. */
  senderEventSeq?: number;
  /** Recipient's `queued` `peer_message` event seq, updated when received or blocked. */
  recipientEventSeq?: number;
  /** `body` is Telra's text, delivered without a sender header. */
  isNotice?: boolean;
}

export interface WorkerRecord {
  workerId: string;
  conversationId: string;
  parentWorkerId?: string;
  /** Root first. Kept here because a closed intermediate can be pruned. */
  ancestorIds: readonly string[];
  depth: number;
  name: string;
  cwd: string;
  sessionId: string;
  /** The name this worker's session knows telra_bus by. Absent without the bus. */
  busServerName?: string;
  model: string;
  choices?: SessionChoices;
  thoughtLevel: string;
  mode: string;
  status: WorkerStatus;
  inFlightPrompts: number;
  nextSeq: number;
  events: WorkerEvent[];
  pendingSteerSeqs: number[];
  pendingPermissions: Map<string, PendingPermissionInternal>;
  /** What the user trusted this worker with. Never saved or passed to another worker. */
  permissionRules: PermissionRule[];
  /** Awaiting Codex tool approvals. Never saved or shared across sessions. */
  mcpCalls: Map<string, { server: string; tool: string }>;
  toolStates: Map<string, { title: string; status: string }>;
  modifiedFiles: Set<string>;
  assistantChunks: string[];
  currentTurnText: string;
  messagedRecipientsThisTurn: Set<string>;
  autoMentionHopCount: number;
  peerQueue: QueuedPeerMessage[];
  contextUsage?: ContextUsage;
  warnings: string[];
  error?: string;
  createdAt: string;
  updatedAt: string;
  promptSettleWaiters: Array<() => void>;
  /** No agent process holds its session: it was restored, or the process exited. */
  detached?: boolean;
  /** Counts cancellations, so a prompt held back by a resume knows it was cancelled. */
  cancellations?: number;
}
