// Turning what was stored of a worker back into a record, and ending what a restart cut off.

import { agentProfile } from "../acp/agent-profile.ts";
import type { WorkerEvent } from "../types.ts";
import type { PendingPermissions } from "./pending-permissions.ts";
import type { PeerMessages } from "./peer-messages.ts";
import type { WorkerActivity } from "./worker-activity.ts";
import type { WorkerRecord } from "./worker-record.ts";
import type { SavedWorker } from "./worker-store.ts";

const INTERRUPTED_NOTE = "A restart interrupted this turn. Send a follow-up to continue it.";

/** The log is only appended to, so later events carry what changed in earlier ones. */
function replayStatusChanges(events: WorkerEvent[]): void {
  const bySeq = new Map(events.map((event) => [event.seq, event]));
  for (const event of events) {
    const target = event.target_seq === undefined ? undefined : bySeq.get(event.target_seq);
    if (!target) continue;
    if (event.type === "user_steer_applied") target.status = "applied";
    if (event.type === "peer_message_updated") target.status = event.status;
  }
}

/** The record as it was saved, still showing any turn that was running. */
export function workerFromSaved(saved: SavedWorker, events: WorkerEvent[]): WorkerRecord {
  replayStatusChanges(events);
  const { pendingPermissions, toolStates, modifiedFiles, ...fields } = saved;
  const profile = agentProfile();
  if (profile.defaultMode === "read-only" && !Object.hasOwn(profile.modeRanks, fields.mode)) {
    fields.warnings = [
      ...fields.warnings,
      `Codex mode "${fields.mode}" is unavailable. Restored this worker as read-only.`,
    ];
    fields.mode = profile.defaultMode;
  }
  return {
    ...fields,
    // Events can be newer than the worker if a save stopped between the two.
    nextSeq: Math.max(fields.nextSeq, (events.at(-1)?.seq ?? 0) + 1),
    events,
    // The next output marks them applied, as it would have without the restart.
    pendingSteerSeqs: events
      .filter((event) => event.type === "user_steer" && event.status === "pending")
      .map((event) => event.seq),
    // Nothing is left to answer: the process that asked is gone.
    pendingPermissions: new Map(
      pendingPermissions.map((p) => [String(p.requestId), { ...p, resolve: () => {} }]),
    ),
    permissionRules: [],
    mcpCalls: new Map(),
    toolStates: new Map(toolStates),
    modifiedFiles: new Set(modifiedFiles),
    messagedRecipientsThisTurn: new Set(),
    autoMentionHopCount: 0,
    promptSettleWaiters: [],
    detached: true,
  };
}

export interface InterruptionDeps {
  activity: WorkerActivity;
  permissions: PendingPermissions;
  peers: PeerMessages;
}

/** Cancels what the worker was waiting on and leaves it idle. Nothing is resumed unasked. */
export function endInterruptedWork(deps: InterruptionDeps, worker: WorkerRecord): void {
  if (worker.inFlightPrompts === 0 && worker.pendingPermissions.size === 0) return;
  deps.permissions.cancelAll(worker);
  deps.peers.blockQueued(worker, "a restart interrupted this worker");
  if (worker.currentTurnText.trim()) worker.assistantChunks.push(worker.currentTurnText);
  worker.currentTurnText = "";
  worker.inFlightPrompts = 0;
  worker.warnings.push(INTERRUPTED_NOTE);
  // An error event, because the sidebar shows those in the history.
  deps.activity.appendEvent(worker, { type: "error", text: INTERRUPTED_NOTE });
  deps.activity.setStatus(worker, "idle");
}
