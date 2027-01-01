// A worker's model, thought level and mode: checking a mode, and applying the three in order.

import { readChoices } from "../acp/session-choices.ts";
import type { AcpClient } from "../acp/acp-client.ts";
import { AcpTimeoutError } from "../acp/acp-messages.ts";
import { createSpawnCancelledError } from "./spawn-cancellation.ts";
import {
  extractOrderedConfigEntries,
  WorkerError,
  type WorkerConfigInput,
  type WorkerMode,
} from "../types.ts";
import type { WorkerActivity } from "./worker-activity.ts";
import { agentProfile } from "../acp/agent-profile.ts";
import { getModePermissiveness, isMorePermissive } from "./worker-limits.ts";
import type { WorkerRecord } from "./worker-record.ts";
import type { WorkerRegistry } from "./worker-registry.ts";

export interface WorkerConfigDeps {
  acp: AcpClient;
  registry: WorkerRegistry;
  activity: WorkerActivity;
}

export function validateWorkerMode(mode: unknown): WorkerMode | undefined {
  if (mode === undefined) return undefined;
  if (typeof mode !== "string") {
    throw new WorkerError(
      "INVALID_INPUT",
      `Invalid argument "mode": expected one of ${Object.keys(agentProfile.modeRanks).join(", ")}, got ${mode === null ? "null" : typeof mode}`,
      { argument: "mode", reason: "invalid_type" },
      400,
    );
  }
  const trimmed = mode.trim();
  if (getModePermissiveness(trimmed) === undefined) {
    throw new WorkerError(
      "INVALID_INPUT",
      `Invalid argument "mode": expected one of ${Object.keys(agentProfile.modeRanks).join(", ")}, got ${JSON.stringify(trimmed)}`,
      { argument: "mode", reason: "invalid_enum" },
      400,
    );
  }
  return trimmed as WorkerMode;
}

/**
 * Applies model, then thought level, then mode, and returns the warnings. A mode that
 * cannot be set is an error; the others are reported as warnings.
 */
export async function applyOrderedConfig(
  deps: WorkerConfigDeps,
  worker: WorkerRecord,
  config: WorkerConfigInput,
  signal?: AbortSignal,
): Promise<string[]> {
  const { acp, registry, activity } = deps;
  const ordered = extractOrderedConfigEntries(config);
  const warnings: string[] = [];

  for (const [key, value] of ordered) {
    if (!registry.isActive(worker)) {
      break;
    }
    if (signal?.aborted) {
      throw createSpawnCancelledError(signal);
    }
    try {
      const response = await agentProfile.setConfigOption(
        acp,
        {
          sessionId: worker.sessionId,
          key,
          value,
        },
        signal ? { signal } : undefined,
      );
      if (!registry.isActive(worker)) {
        break;
      }
      if (signal?.aborted) {
        throw createSpawnCancelledError(signal);
      }
      if (key === "model") worker.model = value;
      if (key === "thought_level") worker.thoughtLevel = value;
      if (key === "mode") {
        // Trust given under one mode must not outlast a move to a stricter one.
        if (isMorePermissive(worker.mode, value)) worker.permissionRules = [];
        worker.mode = value;
      }
      Object.assign(worker, readChoices(response));
      activity.appendEvent(worker, {
        type: "config_updated",
        config_key: key,
        config_value: value,
      });
    } catch (err) {
      if (!registry.isActive(worker)) {
        break;
      }
      if (signal?.aborted) {
        throw createSpawnCancelledError(signal);
      }
      if (err instanceof AcpTimeoutError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (key === "mode") {
        throw new WorkerError(
          "MODE_SET_FAILED",
          `Failed to set mode="${value}": ${msg}`,
          {
            worker_id: worker.workerId,
            mode: value,
          },
          502,
        );
      }
      const warning =
        key === "thought_level"
          ? `Unsupported thought_level "${value}": ${msg}`
          : `Failed to set ${key}="${value}": ${msg}`;
      warnings.push(warning);
      worker.warnings.push(warning);
      activity.appendEvent(worker, {
        type: "warning",
        config_key: key,
        config_value: value,
        text: warning,
      });
    }
  }

  return warnings;
}
