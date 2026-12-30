import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkerStore } from "../../src/workers/worker-store.ts";
import { MemoryWorkerStore } from "../helpers/memory-worker-store.ts";
import { createManager, delay, waitForStatus } from "../helpers/worker-test-utils.ts";

const SAVE_DELAY_MS = 10;
/** Long enough for a scheduled save to have run. */
const SETTLE_MS = SAVE_DELAY_MS * 10;

async function startSaving(store: WorkerStore) {
  const manager = createManager({ store, saveDelayMs: SAVE_DELAY_MS });
  await manager.start();
  return manager;
}

async function spawn(manager: ReturnType<typeof createManager>, prompt: string) {
  const worker = await manager.spawnWorker({ conversation_id: "conv-save", prompt });
  return worker.worker_id;
}

describe("saving workers", () => {
  it("saves an open worker and each of its events once", async () => {
    const store = new MemoryWorkerStore();
    const manager = await startSaving(store);
    try {
      const id = await spawn(manager, "first");
      await waitForStatus(manager, id, "idle");
      await delay(SETTLE_MS);
      await manager.followUpWorker(id, "second");
      await waitForStatus(manager, id, "idle");
      await delay(SETTLE_MS);

      assert.equal(store.workers.get(id)?.status, "idle");
      const saved = store.events.get(id) ?? [];
      const live = manager.pollEvents(id, 0, "conv-save").events;
      assert.deepEqual(
        saved.map((event) => event.seq),
        live.map((event) => event.seq),
      );
    } finally {
      await manager.shutdown();
    }
  });

  it("forgets a closed worker", async () => {
    const store = new MemoryWorkerStore();
    const manager = await startSaving(store);
    try {
      const id = await spawn(manager, "quick");
      await waitForStatus(manager, id, "idle");
      await delay(SETTLE_MS);
      await manager.closeWorker(id);
      await delay(SETTLE_MS);

      assert.equal(store.workers.has(id), false);
      assert.equal(store.events.has(id), false);
    } finally {
      await manager.shutdown();
    }
  });

  it("saves a running turn as running when shut down", async () => {
    const store = new MemoryWorkerStore();
    const manager = await startSaving(store);
    const id = await spawn(manager, "[SLOW_TASK]");
    await manager.shutdown();

    assert.equal(store.workers.get(id)?.status, "running");
    assert.equal(store.workers.get(id)?.inFlightPrompts, 1);
  });

  it("saves messages to main until they are acknowledged", async () => {
    const store = new MemoryWorkerStore();
    const manager = await startSaving(store);
    try {
      const id = await spawn(manager, "quick");
      await waitForStatus(manager, id, "idle");
      const posted = await manager.handlePostMessage(id, "main", "report");
      await delay(SETTLE_MS);
      assert.deepEqual(
        store.inbox.messages.map((message) => message.body),
        ["report"],
      );

      manager.ackMainMessages([posted.message_id], "conv-save");
      await delay(SETTLE_MS);
      assert.deepEqual(store.inbox.messages, []);
    } finally {
      await manager.shutdown();
    }
  });

  it("keeps running and retries when the store fails", async () => {
    const store = new MemoryWorkerStore();
    const save = store.saveWorker.bind(store);
    let failures = 1;
    store.saveWorker = (worker) => {
      if (failures-- > 0) throw new Error("disk full");
      save(worker);
    };
    const manager = await startSaving(store);
    try {
      const id = await spawn(manager, "quick");
      await waitForStatus(manager, id, "idle");
      await delay(SETTLE_MS);

      assert.equal(store.workers.get(id)?.status, "idle");
    } finally {
      await manager.shutdown();
    }
  });
});
