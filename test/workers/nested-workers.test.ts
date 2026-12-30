import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WorkerError } from "../../src/types.ts";
import {
  type BusToolRpcResponse,
  createManager,
  runBusCall,
  waitForStatus,
} from "../helpers/worker-test-utils.ts";

describe("Nested worker spawning and management via telra_bus", () => {
  it("allows a worker to spawn a child, follow up, inspect result, message, and close it while surfacing permissions in the same sidebar", async () => {
    const manager = createManager();
    try {
      const parent = await manager.spawnWorker({
        conversation_id: "conv-nested",
        name: "issue-worker",
        cwd: "/tmp",
        prompt: "[BUS_LIST_TOOLS]",
      });
      assert.equal(parent.depth, 0);
      assert.equal(parent.parent_worker_id, undefined);
      await waitForStatus(manager, parent.worker_id, "idle");

      // Verify all 6 tools are advertised to the worker via telra_bus
      const toolsRpc = JSON.parse(
        manager.getWorkerResult(parent.worker_id, undefined, "conv-nested").final_message,
      ) as BusToolRpcResponse;
      assert.deepEqual(
        toolsRpc.result?.tools?.map((t) => t.name),
        [
          "post_message",
          "spawn_worker",
          "follow_up_worker",
          "get_worker_result",
          "list_workers",
          "close_worker",
        ],
      );

      // Reject attempts to pass conversation_id on telra_bus spawn_worker (not in schema)
      const spoofRpc = await runBusCall(manager, parent.worker_id, "conv-nested", "spawn_worker", {
        name: "visual-inspector",
        prompt: "[REPLY:should-not-spawn]",
        conversation_id: "conv-spoofed",
      });
      assert.equal(spoofRpc.result?.isError, true);
      assert.equal(
        (spoofRpc.result?.structuredContent?.error as { code?: string })?.code,
        "INVALID_INPUT",
      );
      assert.match(
        (spoofRpc.result?.structuredContent?.error as { message?: string })?.message ?? "",
        /conversation_id/,
      );
      assert.equal(manager.listWorkers("conv-nested").length, 1);

      // Spawn a child worker via telra_bus
      const spawnRpc = await runBusCall(manager, parent.worker_id, "conv-nested", "spawn_worker", {
        name: "visual-inspector",
        prompt: "[REPLY:line-1\nline-2\nscreenshot-ok]",
      });
      assert.equal(spawnRpc.result?.isError, undefined);
      const childSpawn = spawnRpc.result?.structuredContent as {
        worker_id: string;
        conversation_id: string;
        parent_worker_id: string;
        depth: number;
      };
      assert.ok(childSpawn.worker_id);
      assert.equal(childSpawn.conversation_id, "conv-nested");
      assert.equal(childSpawn.parent_worker_id, parent.worker_id);
      assert.equal(childSpawn.depth, 1);

      await waitForStatus(manager, childSpawn.worker_id, "idle");

      // Child inherits parent's cwd when omitted
      const listed = manager.listWorkers("conv-nested");
      const childSummary = listed.find((w) => w.worker_id === childSpawn.worker_id);
      assert.equal(childSummary?.cwd, "/tmp");
      assert.equal(childSummary?.parent_worker_id, parent.worker_id);
      assert.equal(childSummary?.depth, 1);

      // Retrieve child result via get_worker_result (with tail_lines)
      const resRpc = await runBusCall(
        manager,
        parent.worker_id,
        "conv-nested",
        "get_worker_result",
        {
          worker_id: childSpawn.worker_id,
          tail_lines: 1,
        },
      );
      assert.equal(resRpc.result?.isError, undefined);
      const childResult = resRpc.result?.structuredContent as {
        final_message: string;
        parent_worker_id: string;
        depth: number;
      };
      assert.equal(childResult.final_message, "screenshot-ok");
      assert.equal(childResult.parent_worker_id, parent.worker_id);
      assert.equal(childResult.depth, 1);

      // Follow up child with a permission request and verify it surfaces in the parent's Telra sidebar poll
      const followUpRpc = await runBusCall(
        manager,
        parent.worker_id,
        "conv-nested",
        "follow_up_worker",
        {
          worker_id: childSpawn.worker_id,
          prompt: "[ASK_PERMISSION]",
        },
      );
      assert.equal(followUpRpc.result?.isError, undefined);
      await waitForStatus(manager, childSpawn.worker_id, "needs_permission");

      const sidebarPoll = manager.pollEvents(childSpawn.worker_id, 0, "conv-nested");
      assert.equal(sidebarPoll.conversation_id, "conv-nested");
      assert.equal(sidebarPoll.pending_permissions.length, 1);
      const permReq = sidebarPoll.pending_permissions[0];
      assert.ok(permReq);
      assert.equal(
        sidebarPoll.workers.find((w) => w.worker_id === childSpawn.worker_id)?.pending_permissions,
        1,
      );

      // Approve child permission from sidebar and let child finish
      manager.resolvePermission(childSpawn.worker_id, permReq.request_id, "allow", "conv-nested");
      await waitForStatus(manager, childSpawn.worker_id, "idle");

      // Child can still post_message back to parent
      const msgBack = await manager.handlePostMessage(
        childSpawn.worker_id,
        parent.worker_id,
        "visual check passed",
      );
      assert.equal(msgBack.ok, true);
      await waitForStatus(manager, parent.worker_id, "idle");

      // Parent closes child via telra_bus
      const closeRpc = await runBusCall(manager, parent.worker_id, "conv-nested", "close_worker", {
        worker_id: childSpawn.worker_id,
      });
      assert.equal(closeRpc.result?.isError, undefined);
      assert.equal(closeRpc.result?.structuredContent?.status, "closed");
    } finally {
      await manager.shutdown();
    }
  });

  it("enforces strict conversation isolation across telra_bus list/get/follow-up/close calls", async () => {
    const manager = createManager();
    try {
      const workerA = await manager.spawnWorker({
        conversation_id: "conv-A",
        name: "alpha",
        prompt: "ready",
      });
      const workerB = await manager.spawnWorker({
        conversation_id: "conv-B",
        name: "beta",
        prompt: "[REPLY:secret-from-B]",
      });
      const unscoped = await manager.spawnWorker({
        name: "unscoped",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(manager, workerA.worker_id, "idle"),
        waitForStatus(manager, workerB.worker_id, "idle"),
        waitForStatus(manager, unscoped.worker_id, "idle"),
      ]);

      // workerA lists only conv-A
      const listA = await runBusCall(manager, workerA.worker_id, "conv-A", "list_workers", {});
      const workersInA = (listA.result?.structuredContent?.workers ?? []) as Array<{
        worker_id: string;
      }>;
      assert.deepEqual(
        workersInA.map((w) => w.worker_id),
        [workerA.worker_id],
      );

      // unscoped worker lists ONLY unscoped workers (strict isolation)
      const listUnscoped = await runBusCall(manager, unscoped.worker_id, "", "list_workers", {});
      const workersInUnscoped = (listUnscoped.result?.structuredContent?.workers ?? []) as Array<{
        worker_id: string;
      }>;
      assert.deepEqual(
        workersInUnscoped.map((w) => w.worker_id),
        [unscoped.worker_id],
      );

      // workerA cannot read, follow up, or close workerB
      const getB = await runBusCall(manager, workerA.worker_id, "conv-A", "get_worker_result", {
        worker_id: workerB.worker_id,
      });
      assert.equal(getB.result?.isError, true);
      assert.equal(
        (getB.result?.structuredContent?.error as { code?: string })?.code,
        "WORKER_NOT_FOUND",
      );

      const followUpB = await runBusCall(manager, workerA.worker_id, "conv-A", "follow_up_worker", {
        worker_id: workerB.worker_id,
        prompt: "hijack",
      });
      assert.equal(followUpB.result?.isError, true);
      assert.equal(
        (followUpB.result?.structuredContent?.error as { code?: string })?.code,
        "WORKER_NOT_FOUND",
      );

      const closeB = await runBusCall(manager, workerA.worker_id, "conv-A", "close_worker", {
        worker_id: workerB.worker_id,
      });
      assert.equal(closeB.result?.isError, true);
      assert.equal(
        (closeB.result?.structuredContent?.error as { code?: string })?.code,
        "WORKER_NOT_FOUND",
      );

      // workerB remains untouched and idle
      assert.equal(manager.getWorkerResult(workerB.worker_id, undefined, "conv-B").status, "idle");
    } finally {
      await manager.shutdown();
    }
  });

  it("blocks cross-conversation parent_worker_id spoofing on spawnWorker", async () => {
    const manager = createManager();
    try {
      const workerB = await manager.spawnWorker({
        conversation_id: "conv-B",
        name: "beta",
        cwd: "/tmp",
        prompt: "ready",
      });
      await waitForStatus(manager, workerB.worker_id, "idle");

      await assert.rejects(
        () =>
          manager.spawnWorker({
            conversation_id: "conv-A",
            parent_worker_id: workerB.worker_id,
            name: "cross-conv-child",
            prompt: "should-fail",
          }),
        (err: unknown) =>
          err instanceof WorkerError && err.code === "WORKER_NOT_FOUND" && err.statusCode === 404,
      );

      // Unscoped caller also cannot attach to a scoped conversation's parent
      await assert.rejects(
        () =>
          manager.spawnWorker({
            conversation_id: "",
            parent_worker_id: workerB.worker_id,
            name: "unscoped-cross-child",
            prompt: "should-fail",
          }),
        (err: unknown) =>
          err instanceof WorkerError && err.code === "WORKER_NOT_FOUND" && err.statusCode === 404,
      );

      assert.equal(manager.listWorkers("conv-A").length, 0);
      assert.equal(manager.listWorkers("conv-B").length, 1);
    } finally {
      await manager.shutdown();
    }
  });

  it("rejects self-targeting follow_up_worker calls via telra_bus without deadlocking", async () => {
    const manager = createManager();
    try {
      const worker = await manager.spawnWorker({
        conversation_id: "conv-self",
        name: "solo",
        prompt: "ready",
      });
      await waitForStatus(manager, worker.worker_id, "idle");

      const selfFollowUp = await runBusCall(
        manager,
        worker.worker_id,
        "conv-self",
        "follow_up_worker",
        {
          worker_id: worker.worker_id,
          prompt: "steer myself",
          interrupt: false,
        },
      );
      assert.equal(selfFollowUp.result?.isError, true);
      assert.equal(
        (selfFollowUp.result?.structuredContent?.error as { code?: string })?.code,
        "INVALID_INPUT",
      );

      const selfInterrupt = await runBusCall(
        manager,
        worker.worker_id,
        "conv-self",
        "follow_up_worker",
        {
          worker_id: worker.worker_id,
          prompt: "interrupt myself",
          interrupt: true,
        },
      );
      assert.equal(selfInterrupt.result?.isError, true);
      assert.equal(
        (selfInterrupt.result?.structuredContent?.error as { code?: string })?.code,
        "INVALID_INPUT",
      );
    } finally {
      await manager.shutdown();
    }
  });
});
