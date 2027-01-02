// Running a planned spawn: the ACP session, the worker record, cancellation and rollback.

import { readChoices } from "../acp/session-choices.ts";
import { parseHost } from "../daemon/host.ts";
import crypto from "node:crypto";
import type { AcpClient } from "../acp/acp-client.ts";
import type { AcpMcpServerHttp } from "../acp/acp-messages.ts";
import { newBusServerName } from "../bus/bus-permission.ts";
import type { LoopbackMcpServer } from "../bus/loopback-mcp.ts";
import { createSpawnCancelledError, raceWithAbort } from "./spawn-cancellation.ts";
import type { SpawnPlan } from "./spawn-plan.ts";
import { WorkerError, type SpawnWorkerInput, type SpawnWorkerResult } from "../types.ts";
import type { WorkerActivity } from "./worker-activity.ts";
import { applyOrderedConfig } from "./worker-config.ts";
import type { WorkerRecord } from "./worker-record.ts";
import type { WorkerRegistry } from "./worker-registry.ts";
import { resolveAllWaiters, type WorkerTurns } from "./worker-turns.ts";

export interface SpawnDeps {
  acp: AcpClient;
  registry: WorkerRegistry;
  activity: WorkerActivity;
  turns: WorkerTurns;
  start: () => Promise<void>;
  /** Read at each use: the server exists only between start and shutdown. */
  loopbackMcp: () => LoopbackMcpServer | null;
}

function rollbackSpawnedWorker(deps: SpawnDeps, worker: WorkerRecord): void {
  deps.loopbackMcp()?.unregisterWorker(worker.workerId);
  deps.acp.closeSession(worker.sessionId);
  worker.peerQueue.length = 0;
  worker.inFlightPrompts = 0;
  resolveAllWaiters(worker);
  // Announced while still registered, so that a wait on an ancestor sees whose child it was.
  deps.activity.setStatus(worker, "closed");
  deps.registry.remove(worker);
}

export async function runSpawn(
  deps: SpawnDeps,
  plan: SpawnPlan,
  input: SpawnWorkerInput,
  signal?: AbortSignal,
): Promise<SpawnWorkerResult> {
  const { acp, registry, turns, loopbackMcp } = deps;
  const { conversationId, parentWorkerId, ancestorIds, depth, cwd, mode, role } = plan;

  if (signal?.aborted) {
    throw createSpawnCancelledError(signal);
  }

  await deps.start();
  await raceWithAbort(acp.ensureStarted(), signal);

  if (signal?.aborted) {
    throw createSpawnCancelledError(signal);
  }

  const workerId = `w-${crypto.randomUUID().slice(0, 8)}`;
  const mcpServers: AcpMcpServerHttp[] = [];
  const bus = loopbackMcp();
  const busServerName = bus ? newBusServerName() : undefined;
  if (bus && busServerName) {
    const token = bus.registerWorker(workerId);
    mcpServers.push({
      type: "http",
      name: busServerName,
      url: bus.url,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    });
  }

  let sessionRes: { sessionId: string; [key: string]: unknown };
  const { pid } = acp;
  const closeUnregistered = (sessionId: string) => {
    if (sessionId && acp.pid === pid) acp.closeSession(sessionId);
  };
  try {
    if (signal && parseHost(process.env.TELRA_HOST) === "codex") {
      // Keep the adapter's reply observable after caller cancellation so the
      // new session can be released even when the caller has already gone.
      const pending = acp.newSession({ cwd, mcpServers });
      sessionRes = await raceWithAbort(pending, signal).catch((error) => {
        if (signal.aborted) {
          void pending.then(
            ({ sessionId }) => closeUnregistered(sessionId),
            () => {
              // A failed session/new acquired no session.
            },
          );
        }
        throw error;
      });
    } else {
      sessionRes = await acp.newSession({ cwd, mcpServers }, signal ? { signal } : undefined);
    }
  } catch (err) {
    loopbackMcp()?.unregisterWorker(workerId);
    if (signal?.aborted) {
      throw createSpawnCancelledError(signal);
    }
    throw err;
  }
  if (parentWorkerId) {
    const currentParent = registry.workers.get(parentWorkerId);
    if (!currentParent || currentParent.status === "closed") {
      loopbackMcp()?.unregisterWorker(workerId);
      closeUnregistered(sessionRes.sessionId);
      throw new WorkerError(
        "WORKER_CLOSED",
        `Parent worker was closed while spawning child: ${parentWorkerId}`,
        undefined,
        409,
      );
    }
  }
  if (signal?.aborted) {
    loopbackMcp()?.unregisterWorker(workerId);
    closeUnregistered(sessionRes.sessionId);
    throw createSpawnCancelledError(signal);
  }
  const sessionId = sessionRes.sessionId;
  if (!sessionId) {
    loopbackMcp()?.unregisterWorker(workerId);
    throw new Error("ACP session/new did not return sessionId");
  }

  const requestedBaseName = input.name?.trim() || role?.agent || workerId;
  const resolvedName = registry.uniqueName(conversationId, requestedBaseName);
  const effectivePrompt = role?.body ? `${role.body}\n\n${input.prompt}` : input.prompt;

  const now = new Date().toISOString();
  const worker: WorkerRecord = {
    workerId,
    conversationId,
    ...(parentWorkerId ? { parentWorkerId } : {}),
    ancestorIds,
    depth,
    name: resolvedName,
    cwd,
    sessionId,
    ...(busServerName ? { busServerName } : {}),
    model: "",
    thoughtLevel: "",
    ...readChoices(sessionRes),
    mode: "",
    status: "starting",
    inFlightPrompts: 0,
    nextSeq: 1,
    events: [],
    pendingSteerSeqs: [],
    pendingPermissions: new Map(),
    permissionRules: [],
    mcpCalls: new Map(),
    toolStates: new Map(),
    modifiedFiles: new Set(),
    assistantChunks: [],
    currentTurnText: "",
    messagedRecipientsThisTurn: new Set(),
    autoMentionHopCount: 0,
    peerQueue: [],
    warnings: [],
    createdAt: now,
    updatedAt: now,
    promptSettleWaiters: [],
  };

  registry.add(worker);

  // Strict ordering: model -> thought_level -> mode
  let warnings: string[];
  try {
    warnings = await applyOrderedConfig(
      deps,
      worker,
      {
        model: input.model,
        thought_level: input.thought_level,
        mode,
      },
      signal,
    );
  } catch (err) {
    if (registry.workers.get(workerId) === worker) {
      rollbackSpawnedWorker(deps, worker);
    }
    throw err;
  }
  if (!registry.isActive(worker)) {
    throw new WorkerError(
      "WORKER_CLOSED",
      `Worker was closed during spawn: ${workerId}`,
      undefined,
      409,
    );
  }
  if (signal?.aborted) {
    rollbackSpawnedWorker(deps, worker);
    throw createSpawnCancelledError(signal);
  }

  registry.activeWorkerByConversation.set(conversationId, workerId);

  turns.prompt(worker, input.prompt, effectivePrompt);

  return {
    worker_id: workerId,
    name: resolvedName,
    conversation_id: conversationId,
    ...(parentWorkerId ? { parent_worker_id: parentWorkerId } : {}),
    session_id: sessionId,
    depth,
    status: worker.status,
    warnings,
  };
}
