// What is kept of open workers so that another daemon process can bring them back.

import type {
  ContextUsage,
  MainInboxMessage,
  PermissionOption,
  SessionChoices,
  WorkerEvent,
  WorkerStatus,
} from "../types.ts";
import type { QueuedPeerMessage } from "./worker-record.ts";

export interface SavedPermission {
  requestId: string | number;
  toolCallId?: string;
  title?: string;
  options: PermissionOption[];
  ts: string;
}

/** A `WorkerRecord` without its events and without what only a live process can hold. */
export interface SavedWorker {
  workerId: string;
  conversationId: string;
  parentWorkerId?: string;
  ancestorIds: readonly string[];
  depth: number;
  name: string;
  cwd: string;
  sessionId: string;
  busServerName?: string;
  model: string;
  choices?: SessionChoices;
  thoughtLevel: string;
  mode: string;
  status: WorkerStatus;
  inFlightPrompts: number;
  nextSeq: number;
  pendingPermissions: SavedPermission[];
  toolStates: Array<[string, { title: string; status: string }]>;
  modifiedFiles: string[];
  assistantChunks: string[];
  currentTurnText: string;
  peerQueue: QueuedPeerMessage[];
  contextUsage?: ContextUsage;
  warnings: string[];
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SavedInbox {
  messages: MainInboxMessage[];
  deliveredIds: string[];
}

export interface SavedState {
  workers: Array<{ worker: SavedWorker; events: WorkerEvent[] }>;
  inbox: SavedInbox;
}

/** Where saved workers live. Every method throws when the storage fails. */
export interface WorkerStore {
  load(): SavedState;
  /** Adds events newer than any appended before. */
  appendEvents(workerId: string, events: readonly WorkerEvent[]): void;
  saveWorker(worker: SavedWorker): void;
  removeWorker(workerId: string): void;
  saveInbox(inbox: SavedInbox): void;
}
