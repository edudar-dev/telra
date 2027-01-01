// What a requested spawn may be: its parent, depth, mode and directory. Starts no process.

import { DEFAULT_WORKER_MODE } from "../acp/agent-profile.ts";
import { loadAgentRole } from "./agent-roles.ts";
import {
  DEFAULT_MAX_SPAWN_DEPTH,
  normalizeConversationId,
  WorkerError,
  type SpawnWorkerInput,
  type WorkerMode,
} from "../types.ts";
import { validateWorkerMode } from "./worker-config.ts";
import { getModePermissiveness, resolveChildCwd } from "./worker-limits.ts";
import { assertWorkerOpen, type WorkerRegistry } from "./worker-registry.ts";

export interface SpawnPlan {
  conversationId: string;
  parentWorkerId?: string;
  /** Root first. */
  ancestorIds: readonly string[];
  depth: number;
  cwd: string;
  mode: WorkerMode;
  role: ReturnType<typeof loadAgentRole> | null;
}

export interface SpawnLimits {
  registry: WorkerRegistry;
  maxSpawnDepth?: number;
  agentsDir?: string;
}

function resolveMaxSpawnDepth(value: number | undefined): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return DEFAULT_MAX_SPAWN_DEPTH;
}

/** Throws the reason a spawn is refused. */
export function planSpawn(limits: SpawnLimits, input: SpawnWorkerInput): SpawnPlan {
  let parentWorkerId: string | undefined;
  let depth = 0;
  let ancestorIds: readonly string[] = [];
  let conversationId = normalizeConversationId(input.conversation_id);
  const requestedMode = validateWorkerMode(input.mode);
  let cwd = input.cwd?.trim() || process.cwd();
  let effectiveMode: WorkerMode = requestedMode ?? DEFAULT_WORKER_MODE;

  const rawAgent = typeof input.agent === "string" ? input.agent.trim() : "";
  const role = rawAgent ? loadAgentRole(rawAgent, limits.agentsDir) : null;

  const rawParentId =
    typeof input.parent_worker_id === "string" ? input.parent_worker_id.trim() : "";
  if (rawParentId) {
    const parent = limits.registry.getOrThrow(
      rawParentId,
      input.conversation_id !== undefined ? conversationId : undefined,
    );
    assertWorkerOpen(parent);
    const maxSpawnDepth = resolveMaxSpawnDepth(limits.maxSpawnDepth);
    depth = parent.depth + 1;
    if (depth > maxSpawnDepth) {
      throw new WorkerError(
        "MAX_SPAWN_DEPTH_EXCEEDED",
        `Cannot spawn child worker: depth ${depth} exceeds maxSpawnDepth (${maxSpawnDepth})`,
        {
          max_spawn_depth: maxSpawnDepth,
          current_depth: parent.depth,
          requested_depth: depth,
          parent_worker_id: parent.workerId,
        },
        409,
      );
    }
    if (!parent.mode) {
      throw new WorkerError(
        "MODE_NOT_APPLIED",
        `Cannot spawn child worker: parent worker ${parent.workerId} has no applied mode`,
        { parent_worker_id: parent.workerId },
        409,
      );
    }
    const parentMode = parent.mode;
    effectiveMode = requestedMode ?? (parentMode as WorkerMode);
    const requestedRank = getModePermissiveness(effectiveMode);
    const parentRank = getModePermissiveness(parentMode);
    if (parentRank !== undefined && requestedRank !== undefined && requestedRank > parentRank) {
      throw new WorkerError(
        "MODE_ESCALATION_DENIED",
        `Cannot spawn child worker with mode "${effectiveMode}": exceeds parent mode "${parentMode}"`,
        {
          parent_worker_id: parent.workerId,
          parent_mode: parentMode,
          requested_mode: effectiveMode,
        },
        403,
      );
    }
    parentWorkerId = parent.workerId;
    conversationId = parent.conversationId;
    ancestorIds = [...parent.ancestorIds, parent.workerId];
    const requestedCwd = input.cwd?.trim();
    cwd = requestedCwd ? resolveChildCwd(parent, requestedCwd) : parent.cwd;
  }

  return {
    conversationId,
    ...(parentWorkerId ? { parentWorkerId } : {}),
    ancestorIds,
    depth,
    cwd,
    mode: effectiveMode,
    role,
  };
}
