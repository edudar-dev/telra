// What a worker may do to others through telra_bus: nothing that reaches beyond its own
// directory, descendants or mode. The main agent and the sidebar are not limited.

import fs from "node:fs";
import path from "node:path";
import { agentProfile } from "../acp/agent-profile.ts";
import { WorkerError } from "../types.ts";
import type { WorkerRecord } from "./worker-record.ts";

export function getModePermissiveness(mode: string): number | undefined {
  const profile = agentProfile();
  const ranks: Record<string, number> = profile.modeRanks;
  if (Object.hasOwn(ranks, mode)) return ranks[mode];
  // An unfamiliar Codex preset can never grant a child more than read-only access.
  return profile.defaultMode === "read-only" ? ranks["read-only"] : undefined;
}

/** Answers yes when either mode is unknown, so that callers refuse. */
export function isMorePermissive(mode: string, than: string): boolean {
  const rank = getModePermissiveness(mode);
  const limit = getModePermissiveness(than);
  return rank === undefined || limit === undefined || rank > limit;
}

function realDirectory(directory: string): string {
  try {
    // `native` also restores the on-disk case on case-insensitive file systems.
    return fs.realpathSync.native(directory);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WorkerError(
      "INVALID_INPUT",
      `Cannot resolve directory "${directory}": ${reason}`,
      { argument: "cwd" },
      400,
    );
  }
}

/**
 * The directory a child runs in: `requested`, resolved against the parent's, with symlinks
 * followed so that a link cannot lead outside.
 */
export function resolveChildCwd(parent: WorkerRecord, requested: string): string {
  const root = realDirectory(parent.cwd);
  const cwd = realDirectory(path.resolve(root, requested));
  const relative = path.relative(root, cwd);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new WorkerError(
      "CWD_OUTSIDE_PARENT",
      `Cannot spawn child worker in "${cwd}": it is outside the parent's cwd "${root}"`,
      { parent_worker_id: parent.workerId, parent_cwd: root, requested_cwd: cwd },
      403,
    );
  }
  return cwd;
}

export function assertDescendant(caller: WorkerRecord, target: WorkerRecord): void {
  if (!target.ancestorIds.includes(caller.workerId)) {
    throw new WorkerError(
      "NOT_A_DESCENDANT",
      `Worker ${target.workerId} is not a descendant of ${caller.workerId}; a worker can only follow up on, wait for or close workers it spawned, directly or indirectly`,
      { worker_id: target.workerId },
      403,
    );
  }
}

export function assertNotMorePermissive(caller: WorkerRecord, target: WorkerRecord): void {
  if (isMorePermissive(target.mode, caller.mode)) {
    throw new WorkerError(
      "MODE_ESCALATION_DENIED",
      `Cannot prompt worker ${target.workerId}: its mode "${target.mode}" is more permissive than "${caller.mode}"`,
      { worker_id: target.workerId, caller_mode: caller.mode, target_mode: target.mode },
      403,
    );
  }
}

/** Telra's own words about a finished child. It must never carry the child's text. */
export function formatCompletionNotice(child: WorkerRecord): string {
  // A turn can also end in a refusal or a token limit, so claim no more than this.
  const outcome = child.error ? " with an error" : "";
  return `[Telra] Your child worker ${child.name} (${child.workerId}) finished its turn${outcome}. Read its answer with get_worker_result.`;
}
