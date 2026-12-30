import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startDaemon } from "../../src/daemon.ts";
import type { WorkerManager } from "../../src/workers/worker-manager.ts";
import { MOCK_ACP, waitForStatus } from "./worker-test-utils.ts";

export async function startTestDaemon() {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-w-"));
  const daemon = await startDaemon({
    runtimeDir,
    acpCommand: process.execPath,
    acpArgs: [MOCK_ACP],
    sandbox: false,
    enableLoopbackMcp: true,
  });
  const close = async () => {
    await daemon.close();
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  };
  return { daemon, runtimeDir, close };
}

export async function spawnScopedPair(manager: WorkerManager) {
  const wConvA = await manager.spawnWorker({
    conversation_id: "conv-ctl-a",
    name: "ctl-a",
    prompt: "quick-a",
  });
  const wConvB = await manager.spawnWorker({
    conversation_id: "conv-ctl-b",
    name: "ctl-b",
    prompt: "quick-b",
  });
  await waitForStatus(manager, wConvA.worker_id, "idle");
  await waitForStatus(manager, wConvB.worker_id, "idle");
  return { wConvA, wConvB };
}
