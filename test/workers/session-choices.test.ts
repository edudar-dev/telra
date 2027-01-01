import assert from "node:assert/strict";
import { it } from "node:test";
import { MemoryWorkerStore } from "../helpers/memory-worker-store.ts";
import { createManager, MOCK_ACP, waitForStatus } from "../helpers/worker-test-utils.ts";

it("reports session choices and replaces them when a model changes", async () => {
  const manager = createManager({ acpArgs: [MOCK_ACP, "--choices"] });
  try {
    const { worker_id } = await manager.spawnWorker({
      conversation_id: "choices",
      prompt: "hello",
    });
    await waitForStatus(manager, worker_id, "idle");
    const [worker] = manager.listWorkers();
    assert.equal(worker?.model, "baseline");
    assert.deepEqual(worker?.config_options?.model, [
      { value: "baseline", name: "Baseline" },
      { value: "fast", name: "Fast" },
    ]);
    const changed = await manager.setWorkerConfig(worker_id, { model: "fast" });
    assert.deepEqual(changed.worker.config_options?.thought_level, [
      { value: "short", name: "Brief" },
    ]);
    assert.equal(changed.worker.thought_level, "short");
    assert.equal(changed.worker.config_options?.model?.length, 1);
  } finally {
    await manager.shutdown();
  }
});

it("allows a model change before the first follow-up after restart", async () => {
  const store = new MemoryWorkerStore();
  const before = createManager({ store, acpArgs: [MOCK_ACP, "--choices"] });
  await before.start();
  try {
    const { worker_id } = await before.spawnWorker({ conversation_id: "choices", prompt: "hello" });
    await waitForStatus(before, worker_id, "idle");
  } finally {
    await before.shutdown();
  }
  const after = createManager({ store, acpArgs: [MOCK_ACP, "--choices"] });
  try {
    await after.start();
    const [worker] = after.listWorkers();
    assert.ok(worker);
    assert.equal(worker.config_options?.model?.length, 2);
    const { worker: changed } = await after.setWorkerConfig(worker.worker_id, { model: "fast" });
    assert.equal(changed.model, "fast");
    assert.equal(changed.config_options?.model?.length, 1);
  } finally {
    await after.shutdown();
  }
});
