// What the telra_bus tools do once a worker calls them.

import type {
  CloseWorkerResult,
  CompactWorkerSummary,
  FollowUpWorkerResult,
  PostMessageResult,
  SpawnWorkerInput,
  SpawnWorkerResult,
  WorkerResultPayload,
} from "./types.ts";

export type BusSpawnWorkerInput = Omit<SpawnWorkerInput, "conversation_id" | "parent_worker_id">;

export interface LoopbackMcpHandlers {
  postMessage: (
    senderWorkerId: string,
    recipient: string,
    body: string,
  ) => Promise<PostMessageResult> | PostMessageResult;
  spawnWorker: (
    callerWorkerId: string,
    input: BusSpawnWorkerInput,
    options?: { signal?: AbortSignal },
  ) => Promise<SpawnWorkerResult> | SpawnWorkerResult;
  followUpWorker: (
    callerWorkerId: string,
    workerId: string,
    prompt: string,
    interrupt?: boolean,
  ) => Promise<FollowUpWorkerResult> | FollowUpWorkerResult;
  getWorkerResult: (
    callerWorkerId: string,
    workerId: string,
    tailLines?: number,
    allTurns?: boolean,
  ) => Promise<WorkerResultPayload> | WorkerResultPayload;
  listWorkers: (
    callerWorkerId: string,
  ) =>
    | Promise<{ conversation_id: string | null; workers: CompactWorkerSummary[] }>
    | { conversation_id: string | null; workers: CompactWorkerSummary[] };
  closeWorker: (
    callerWorkerId: string,
    workerId: string,
  ) => Promise<CloseWorkerResult> | CloseWorkerResult;
}
