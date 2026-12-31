// What a worker may do through telra_bus.

import type { LoopbackMcpHandlers } from "./bus-tool-calls.ts";
import {
  DEFAULT_BUS_WAIT_TIMEOUT_SEC,
  WorkerError,
  type BusWaitReason,
  type CloseWorkerResult,
  type FollowUpWorkerResult,
  type PostMessageResult,
  type SpawnWorkerInput,
  type SpawnWorkerResult,
  type WorkerResultPayload,
  type WorkerSummary,
} from "../types.ts";
import { assertDescendant, assertNotMorePermissive } from "../workers/worker-limits.ts";
import { assertWorkerNotStarting, type WorkerRegistry } from "../workers/worker-registry.ts";
import { toCompactWorkerSummaries } from "../workers/worker-views.ts";
import type { WaitOptions, WaitResult } from "../workers/worker-wait.ts";

function busWaitReason(reason: WaitResult["reason"]): BusWaitReason {
  if (reason === "worker_idle" || reason === "all_idle") return "settled";
  if (reason === "main_message") {
    throw new Error("A worker's wait cannot end on a message to main");
  }
  return reason;
}

/** The operations of the daemon that a worker's request ends up in. */
export interface BusOperations {
  handlePostMessage: (
    senderWorkerId: string,
    recipient: string,
    body: string,
  ) => Promise<PostMessageResult>;
  spawnWorker: (
    input: SpawnWorkerInput,
    options?: { signal?: AbortSignal },
  ) => Promise<SpawnWorkerResult>;
  followUpWorker: (
    workerId: string,
    prompt: string,
    interrupt: boolean,
    conversationId: string,
  ) => Promise<FollowUpWorkerResult>;
  getWorkerResult: (
    workerId: string,
    tailLines: number | undefined,
    conversationId: string,
    allTurns: boolean | undefined,
  ) => WorkerResultPayload;
  listWorkers: (conversationId: string, options: { strict: boolean }) => WorkerSummary[];
  closeWorker: (workerId: string, conversationId: string) => Promise<CloseWorkerResult>;
  waitForEvent: (options: WaitOptions) => Promise<WaitResult>;
}

export function createBusHandlers(
  registry: WorkerRegistry,
  operations: BusOperations,
): LoopbackMcpHandlers {
  return {
    postMessage: (senderId, recipient, body) => {
      registry.getBusCallerOrThrow(senderId);
      return operations.handlePostMessage(senderId, recipient, body);
    },
    spawnWorker: (callerId, input, options) => {
      const caller = registry.getBusCallerOrThrow(callerId);
      return operations.spawnWorker(
        {
          ...input,
          conversation_id: caller.conversationId,
          parent_worker_id: caller.workerId,
        },
        options,
      );
    },
    followUpWorker: (callerId, workerId, prompt, interrupt) => {
      const caller = registry.getBusCallerOrThrow(callerId);
      if (workerId === caller.workerId) {
        throw new WorkerError(
          "INVALID_INPUT",
          "A worker cannot follow up on itself",
          undefined,
          400,
        );
      }
      const target = registry.getOrThrow(workerId, caller.conversationId);
      assertDescendant(caller, target);
      assertWorkerNotStarting(target);
      assertNotMorePermissive(caller, target);
      return operations.followUpWorker(workerId, prompt, Boolean(interrupt), caller.conversationId);
    },
    getWorkerResult: (callerId, workerId, tailLines, allTurns) => {
      const caller = registry.getBusCallerOrThrow(callerId);
      return operations.getWorkerResult(workerId, tailLines, caller.conversationId, allTurns);
    },
    listWorkers: (callerId) => {
      const caller = registry.getBusCallerOrThrow(callerId);
      const workers = operations.listWorkers(caller.conversationId, { strict: true });
      return {
        conversation_id: caller.conversationId || null,
        workers: toCompactWorkerSummaries(workers),
      };
    },
    waitForWorkers: async (callerId, input, options) => {
      const caller = registry.getBusCallerOrThrow(callerId);
      for (const workerId of input.worker_ids ?? []) {
        assertDescendant(caller, registry.getOrThrow(workerId, caller.conversationId));
      }
      const result = await operations.waitForEvent({
        ids: input.worker_ids,
        mode: input.mode,
        timeoutSec: input.timeout_seconds ?? DEFAULT_BUS_WAIT_TIMEOUT_SEC,
        conversationId: caller.conversationId,
        callerWorkerId: caller.workerId,
        signal: options?.signal,
      });
      return {
        reason: busWaitReason(result.reason),
        ...(result.worker ? { worker_id: result.worker.worker_id } : {}),
        workers: toCompactWorkerSummaries(result.workers),
      };
    },
    closeWorker: (callerId, workerId) => {
      const caller = registry.getBusCallerOrThrow(callerId);
      assertDescendant(caller, registry.getOrThrow(workerId, caller.conversationId));
      return operations.closeWorker(workerId, caller.conversationId);
    },
  };
}
