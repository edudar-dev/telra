import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WaitResult } from "../../src/workers/worker-wait.ts";
import { createManager, waitForStatus } from "../helpers/worker-test-utils.ts";

const CONVERSATION = "conv-wait-descendants";
const BLOCKED_WAIT_SEC = 0.2;
const SETTLING_WAIT_SEC = 5;

type Manager = ReturnType<typeof createManager>;

async function spawnIdle(manager: Manager, name: string, parentId?: string): Promise<string> {
  const { worker_id } = await manager.spawnWorker({
    conversation_id: CONVERSATION,
    name,
    prompt: "ready",
    ...(parentId ? { parent_worker_id: parentId } : {}),
  });
  await waitForStatus(manager, worker_id, "idle");
  return worker_id;
}

/** Leaves the worker in `needs_permission` until `allow` is called. */
async function block(manager: Manager, workerId: string): Promise<void> {
  await manager.followUpWorker(workerId, "[ASK_PERMISSION]", false, CONVERSATION);
  await waitForStatus(manager, workerId, "needs_permission");
}

function allow(manager: Manager, workerId: string): void {
  const [permission] = manager.pollEvents(workerId, 0, CONVERSATION).pending_permissions;
  assert.ok(permission);
  manager.resolvePermission(workerId, permission.request_id, "allow", CONVERSATION);
}

function waitAllIdle(manager: Manager, id: string, timeoutSec: number): Promise<WaitResult> {
  return manager.waitForEvent({
    ids: [id],
    conversationId: CONVERSATION,
    mode: "all_idle",
    timeoutSec,
  });
}

async function withManager(run: (manager: Manager) => Promise<void>): Promise<void> {
  const manager = createManager();
  try {
    await run(manager);
  } finally {
    await manager.shutdown();
  }
}

describe("wait --all-idle --ids with descendant workers", () => {
  it("waits for a busy direct child and resolves once it settles", () =>
    withManager(async (manager) => {
      const parent = await spawnIdle(manager, "parent");
      const child = await spawnIdle(manager, "child", parent);
      await block(manager, child);

      assert.equal((await waitAllIdle(manager, parent, BLOCKED_WAIT_SEC)).reason, "timeout");

      const settling = waitAllIdle(manager, parent, SETTLING_WAIT_SEC);
      allow(manager, child);
      assert.equal((await settling).reason, "all_idle");
    }));

  it("waits for a grandchild below a closed child, and ignores closed descendants", () =>
    withManager(async (manager) => {
      const parent = await spawnIdle(manager, "parent");
      const child = await spawnIdle(manager, "child", parent);
      const grandchild = await spawnIdle(manager, "grandchild", child);
      await block(manager, grandchild);
      await manager.closeWorker(child, CONVERSATION);

      assert.equal((await waitAllIdle(manager, parent, BLOCKED_WAIT_SEC)).reason, "timeout");

      const settling = waitAllIdle(manager, parent, SETTLING_WAIT_SEC);
      await manager.closeWorker(grandchild, CONVERSATION);
      assert.equal((await settling).reason, "all_idle");
    }));

  it("waits for a child spawned while the wait is active", () =>
    withManager(async (manager) => {
      const parent = await spawnIdle(manager, "parent");
      await block(manager, parent);

      let resolved = false;
      const settling = waitAllIdle(manager, parent, SETTLING_WAIT_SEC).then((result) => {
        resolved = true;
        return result;
      });
      const child = await spawnIdle(manager, "child", parent);
      await block(manager, child);
      allow(manager, parent);
      await waitForStatus(manager, parent, "idle");
      assert.equal(resolved, false, "resolved while the new child was still blocked");

      allow(manager, child);
      assert.equal((await settling).reason, "all_idle");
    }));

  it("resolves when a child's spawn is rolled back during the wait", () =>
    withManager(async (manager) => {
      const parent = await spawnIdle(manager, "parent");
      const { acp } = manager as unknown as {
        acp: { setConfigOption: (params: { configId: string }) => Promise<unknown> };
      };
      let rejectConfig: (reason: Error) => void = () => {};
      const configuring = new Promise<void>((started) => {
        acp.setConfigOption = () =>
          new Promise((_, reject) => {
            rejectConfig = reject;
            started();
          });
      });

      const spawning = manager.spawnWorker({
        conversation_id: CONVERSATION,
        name: "child",
        prompt: "ready",
        parent_worker_id: parent,
      });
      await configuring;
      const settling = waitAllIdle(manager, parent, SETTLING_WAIT_SEC);
      rejectConfig(new Error("mode rejected"));
      await assert.rejects(spawning, /mode rejected/);
      assert.equal((await settling).reason, "all_idle");
    }));

  it("reports a descendant's error instead of waiting for it to go idle", () =>
    withManager(async (manager) => {
      const parent = await spawnIdle(manager, "parent");
      const child = await spawnIdle(manager, "child", parent);

      await block(manager, parent);
      const live = waitAllIdle(manager, parent, SETTLING_WAIT_SEC);
      await manager.followUpWorker(child, "[ERROR_AFTER_CHUNK:boom]", false, CONVERSATION);
      const liveResult = await live;
      assert.equal(liveResult.reason, "worker_error");
      assert.equal(liveResult.worker?.worker_id, child);

      const later = await waitAllIdle(manager, parent, SETTLING_WAIT_SEC);
      assert.equal(later.reason, "worker_error");
      assert.equal(later.worker?.worker_id, child);
    }));
});
