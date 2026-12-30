import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkerEvent } from "../../src/types.ts";
import { workerFromSaved } from "../../src/workers/restored-worker.ts";
import type { SavedWorker } from "../../src/workers/worker-store.ts";
import { MemoryWorkerStore } from "../helpers/memory-worker-store.ts";
import { createManager, waitForStatus } from "../helpers/worker-test-utils.ts";

type Manager = ReturnType<typeof createManager>;

const CONVERSATION = "conv-restore";

async function startWith(store: MemoryWorkerStore): Promise<Manager> {
  const manager = createManager({ store });
  await manager.start();
  return manager;
}

/** Runs `work`, shuts the manager down, and returns what a new one restores from its store. */
async function restartAfter(work: (manager: Manager) => Promise<void>) {
  const store = new MemoryWorkerStore();
  const before = await startWith(store);
  try {
    await work(before);
  } finally {
    await before.shutdown();
  }
  return { store, manager: await startWith(store) };
}

function savedWorker(store: MemoryWorkerStore): SavedWorker {
  const [worker] = store.load().workers;
  assert.ok(worker);
  return worker.worker;
}

async function spawn(manager: Manager, prompt: string, name?: string): Promise<string> {
  const worker = await manager.spawnWorker({ conversation_id: CONVERSATION, prompt, name });
  return worker.worker_id;
}

function eventsOf(manager: Manager, workerId: string): WorkerEvent[] {
  return manager.pollEvents(workerId, 0, CONVERSATION).events;
}

function waitForText(manager: Manager, workerId: string): Promise<void> {
  return new Promise((resolve) => {
    manager.on("worker_event", (id: string, event: WorkerEvent) => {
      if (id === workerId && event.type === "assistant_chunk") resolve();
    });
  });
}

describe("restoring workers", () => {
  it("brings back a finished worker with its settings, history and messages", async () => {
    let id = "";
    let history: WorkerEvent[] = [];
    const { manager } = await restartAfter(async (before) => {
      id = await spawn(before, "hello", "reader");
      await waitForStatus(before, id, "idle");
      await before.handlePostMessage(id, "main", "report");
      history = eventsOf(before, id);
    });
    try {
      const [worker] = manager.listWorkers(CONVERSATION);
      assert.equal(worker?.worker_id, id);
      assert.equal(worker?.name, "reader");
      assert.equal(worker?.status, "idle");
      assert.equal(manager.getWorkerResult(id).final_message, "echo:hello");
      assert.deepEqual(manager.getWorkerResult(id).warnings, []);
      assert.deepEqual(eventsOf(manager, id), history);
      assert.deepEqual(
        manager.getMainMessages(false, CONVERSATION).map((message) => message.body),
        ["report"],
      );
    } finally {
      await manager.shutdown();
    }
  });

  it("shows a running turn as interrupted and keeps what it had said", async () => {
    let id = "";
    const { store, manager } = await restartAfter(async (before) => {
      id = await spawn(before, "[SLOW_TASK]");
      await waitForText(before, id);
    });
    try {
      const result = manager.getWorkerResult(id);
      assert.equal(result.status, "idle");
      assert.equal(result.final_message, "working...");
      assert.match(result.warnings.join(), /restart/);
      assert.ok(
        eventsOf(manager, id).some((e) => e.type === "error" && /restart/.test(e.text ?? "")),
      );
    } finally {
      await manager.shutdown();
    }

    const again = await startWith(store);
    try {
      const interruptions = eventsOf(again, id).filter((event) => event.type === "error");
      assert.equal(interruptions.length, 1);
    } finally {
      await again.shutdown();
    }
  });

  it("marks a steer pending at the restart as applied on the next output", async () => {
    let id = "";
    const { store, manager } = await restartAfter(async (before) => {
      id = await spawn(before, "[SLOW_TASK]");
      await waitForText(before, id);
      await before.steerWorker(id, "[SLOW_TASK] again");
    });
    try {
      const restored = store.load().workers[0]?.events ?? [];
      const steer = restored.find((event) => event.type === "user_steer");
      assert.equal(steer?.status, "pending");
      assert.deepEqual(workerFromSaved(savedWorker(store), restored).pendingSteerSeqs, [
        steer?.seq,
      ]);
    } finally {
      await manager.shutdown();
    }
  });

  it("records an open permission request as cancelled", async () => {
    let id = "";
    const { manager } = await restartAfter(async (before) => {
      id = await spawn(before, "[ASK_PERMISSION]");
      await waitForStatus(before, id, "needs_permission");
    });
    try {
      assert.equal(manager.listWorkers()[0]?.pending_permissions, 0);
      assert.equal(manager.listWorkers()[0]?.status, "idle");
      const resolved = eventsOf(manager, id).find((e) => e.type === "permission_resolved");
      assert.equal(resolved?.status, "cancelled");
    } finally {
      await manager.shutdown();
    }
  });

  it("does not start a turn for a queued message, and marks it undelivered", async () => {
    let id = "";
    let senderId = "";
    const { manager } = await restartAfter(async (before) => {
      senderId = await spawn(before, "quick", "sender");
      await waitForStatus(before, senderId, "idle");
      id = await spawn(before, "[SLOW_TASK]", "busy");
      const posted = await before.handlePostMessage(senderId, "busy", "later");
      assert.equal(posted.delivered, "queued");
    });
    try {
      const statusOf = (workerId: string) =>
        eventsOf(manager, workerId)
          .filter((event) => event.type === "peer_message")
          .map((event) => event.status);
      assert.equal(manager.getWorkerResult(id).status, "idle");
      assert.deepEqual(statusOf(id), ["blocked"]);
      assert.deepEqual(statusOf(senderId), ["blocked"]);
      assert.match(manager.getWorkerResult(id).warnings.join(), /queued message from/);
    } finally {
      await manager.shutdown();
    }
  });
});
