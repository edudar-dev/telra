import type { WorkerManager } from "../../src/workers/worker-manager.ts";

/** Deliver an ACP session update without driving the mock agent to produce it. */
export function emitMockSessionUpdate(
  manager: WorkerManager,
  sessionId: string,
  update: Record<string, unknown>,
): void {
  (
    manager as unknown as { handleSessionUpdate: (params: Record<string, unknown>) => void }
  ).handleSessionUpdate({ sessionId, update });
}
