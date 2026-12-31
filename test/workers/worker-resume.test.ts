import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryWorkerStore } from "../helpers/memory-worker-store.ts";
import { createManager, runBusCall, waitForStatus } from "../helpers/worker-test-utils.ts";

const CONVERSATION = "conv-resume";

/** Spawns a worker, restarts the manager, and returns the new one with the worker's id. */
async function restoreOne(mode?: string, store = new MemoryWorkerStore()) {
  const before = createManager({ store });
  const { worker_id: id } = await before.spawnWorker({
    conversation_id: CONVERSATION,
    prompt: "hello",
    model: "model-a",
    thought_level: "high",
    mode,
  });
  await waitForStatus(before, id, "idle");
  await before.shutdown();
  const manager = createManager({ store });
  await manager.start();
  return { manager, id };
}

async function answerTo(manager: ReturnType<typeof createManager>, id: string, prompt: string) {
  await manager.followUpWorker(id, prompt);
  await waitForStatus(manager, id, "idle");
  return manager.getWorkerResult(id).final_message;
}

describe("resuming restored workers", () => {
  it("resumes the session with the worker's settings on a follow-up", async () => {
    const { manager, id } = await restoreOne("plan");
    try {
      assert.equal(manager.acpPid, null, "nothing runs until asked");
      assert.equal(
        await answerTo(manager, id, "[REPORT_CONFIG_ORDER]"),
        "ORDER:model=model-a,thought_level=high,mode=plan",
      );
    } finally {
      await manager.shutdown();
    }
  });

  it("gives the resumed session the peer tools again", async () => {
    const { manager, id } = await restoreOne();
    try {
      const reply = await runBusCall(manager, id, CONVERSATION, "post_message", {
        recipient: "main",
        body: "back",
      });
      assert.equal(reply.result?.isError ?? false, false);
      assert.equal(manager.getMainMessages(false, CONVERSATION)[0]?.body, "back");
    } finally {
      await manager.shutdown();
    }
  });

  it("resumes before changing a restored worker's settings", async () => {
    const { manager, id } = await restoreOne();
    try {
      const { warnings } = await manager.setWorkerConfig(id, { model: "model-b" });
      assert.deepEqual(warnings, []);
      assert.match(await answerTo(manager, id, "[REPORT_CONFIG_ORDER]"), /model=model-b$/);
    } finally {
      await manager.shutdown();
    }
  });

  it("sends nothing for a turn interrupted while the session resumes", async () => {
    const { manager, id } = await restoreOne();
    try {
      await manager.followUpWorker(id, "dropped");
      await manager.interruptWorker(id);
      await waitForStatus(manager, id, "idle");
      assert.equal(manager.getWorkerResult(id).final_message, "echo:hello");
    } finally {
      await manager.shutdown();
    }
  });

  it("reports a session that cannot be resumed and tries again next time", async () => {
    const store = new MemoryWorkerStore();
    const { manager, id } = await restoreOne(undefined, store);
    await manager.shutdown();
    const saved = store.workers.get(id);
    assert.ok(saved);
    store.workers.set(id, { ...saved, sessionId: "gone" });

    const broken = createManager({ store });
    await broken.start();
    try {
      await broken.followUpWorker(id, "anyone there?");
      await waitForStatus(broken, id, "error");
      assert.match(broken.getWorkerResult(id).error ?? "", /Unknown session/);
      await broken.followUpWorker(id, "again");
      await waitForStatus(broken, id, "error");
    } finally {
      await broken.shutdown();
    }
  });
});
