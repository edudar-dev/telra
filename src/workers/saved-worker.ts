// Turning a worker record into what is stored of it.

import type { WorkerRecord } from "./worker-record.ts";
import type { SavedWorker } from "./worker-store.ts";

export function savedWorkerOf(worker: WorkerRecord): SavedWorker {
  return {
    workerId: worker.workerId,
    conversationId: worker.conversationId,
    ...(worker.parentWorkerId ? { parentWorkerId: worker.parentWorkerId } : {}),
    ancestorIds: worker.ancestorIds,
    depth: worker.depth,
    name: worker.name,
    cwd: worker.cwd,
    sessionId: worker.sessionId,
    ...(worker.busServerName ? { busServerName: worker.busServerName } : {}),
    model: worker.model,
    ...(worker.choices && { choices: worker.choices }),
    thoughtLevel: worker.thoughtLevel,
    mode: worker.mode,
    status: worker.status,
    inFlightPrompts: worker.inFlightPrompts,
    nextSeq: worker.nextSeq,
    pendingPermissions: Array.from(
      worker.pendingPermissions.values(),
      ({ resolve: _, workerRule: __, ...permission }) => permission,
    ),
    toolStates: Array.from(worker.toolStates),
    modifiedFiles: Array.from(worker.modifiedFiles),
    assistantChunks: worker.assistantChunks,
    currentTurnText: worker.currentTurnText,
    peerQueue: worker.peerQueue,
    ...(worker.contextUsage ? { contextUsage: worker.contextUsage } : {}),
    warnings: worker.warnings,
    ...(worker.error ? { error: worker.error } : {}),
    createdAt: worker.createdAt,
    updatedAt: worker.updatedAt,
  };
}
