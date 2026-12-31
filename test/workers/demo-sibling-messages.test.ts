import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { postSiblingMessages } from "../../scripts/demo/seed-demo.ts";
import type { WorkerMode } from "../../src/types.ts";
import type { WorkerManager } from "../../src/workers/worker-manager.ts";
import { createManager, waitForStatus } from "../helpers/worker-test-utils.ts";

const CONVERSATION = "demo-conv-siblings";

async function spawnIdle(manager: WorkerManager, mode: WorkerMode) {
  const { worker_id } = await manager.spawnWorker({
    prompt: "hello",
    mode,
    conversation_id: CONVERSATION,
  });
  await waitForStatus(manager, worker_id, "idle");
  return { worker_id, conversation_id: CONVERSATION, mode };
}

function receivedPeerMessages(manager: WorkerManager, workerId: string): number {
  return manager
    .pollEvents(workerId, 0, CONVERSATION)
    .events.filter((e) => e.type === "peer_message" && e.recipient === workerId).length;
}

describe("demo sibling messages", () => {
  it("sends from the more permissive sibling, so the daemon accepts it", async () => {
    const manager = createManager();
    try {
      const stricter = await spawnIdle(manager, "plan");
      const looser = await spawnIdle(manager, "auto");

      const refusals = await postSiblingMessages(manager, [stricter, looser]);

      assert.deepEqual(refusals, []);
      assert.equal(receivedPeerMessages(manager, stricter.worker_id), 1);
    } finally {
      await manager.shutdown();
    }
  });

  it("reports a message the daemon refuses", async () => {
    const manager = createManager();
    try {
      const first = await spawnIdle(manager, "default");
      const second = await spawnIdle(manager, "default");
      await manager.closeWorker(second.worker_id, CONVERSATION);

      const refusals = await postSiblingMessages(manager, [first, second]);

      assert.equal(refusals.length, 1);
      assert.match(refusals[0] ?? "", /recipient_closed/);
    } finally {
      await manager.shutdown();
    }
  });
});
