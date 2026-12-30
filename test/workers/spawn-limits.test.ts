import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { startDaemon } from "../../src/daemon.ts";
import {
  createManager,
  MOCK_ACP,
  runBusCall,
  waitForStatus,
} from "../helpers/worker-test-utils.ts";

describe("Nested worker spawning and management via telra_bus", () => {
  it("enforces default maxSpawnDepth (2) and configurable maxSpawnDepth with structured errors", async () => {
    // 1) Default maxSpawnDepth = 2: depth 0 -> 1 -> 2 allowed, depth 3 rejected
    const manager = createManager();
    try {
      const root = await manager.spawnWorker({
        conversation_id: "conv-depth",
        name: "root",
        prompt: "ready",
      });
      assert.equal(root.depth, 0);
      await waitForStatus(manager, root.worker_id, "idle");

      const childRpc = await runBusCall(manager, root.worker_id, "conv-depth", "spawn_worker", {
        name: "child",
        prompt: "ready",
      });
      assert.equal(childRpc.result?.isError, undefined);
      const child = childRpc.result?.structuredContent as {
        worker_id: string;
        depth: number;
        parent_worker_id: string;
      };
      assert.equal(child.depth, 1);
      assert.equal(child.parent_worker_id, root.worker_id);
      await waitForStatus(manager, child.worker_id, "idle");

      const grandchildRpc = await runBusCall(
        manager,
        child.worker_id,
        "conv-depth",
        "spawn_worker",
        {
          name: "grandchild",
          prompt: "ready",
        },
      );
      assert.equal(grandchildRpc.result?.isError, undefined);
      const grandchild = grandchildRpc.result?.structuredContent as {
        worker_id: string;
        depth: number;
        parent_worker_id: string;
      };
      assert.equal(grandchild.depth, 2);
      assert.equal(grandchild.parent_worker_id, child.worker_id);
      await waitForStatus(manager, grandchild.worker_id, "idle");

      // Grandchild (depth 2) attempting to spawn depth 3 must fail cleanly
      const tooDeepRpc = await runBusCall(
        manager,
        grandchild.worker_id,
        "conv-depth",
        "spawn_worker",
        {
          name: "too-deep",
          prompt: "should-not-spawn",
        },
      );
      assert.equal(tooDeepRpc.result?.isError, true);
      const errObj = tooDeepRpc.result?.structuredContent?.error as {
        code: string;
        details: {
          max_spawn_depth: number;
          current_depth: number;
          requested_depth: number;
          parent_worker_id: string;
        };
      };
      assert.equal(errObj.code, "MAX_SPAWN_DEPTH_EXCEEDED");
      assert.equal(errObj.details.max_spawn_depth, 2);
      assert.equal(errObj.details.current_depth, 2);
      assert.equal(errObj.details.requested_depth, 3);
      assert.equal(errObj.details.parent_worker_id, grandchild.worker_id);

      // No 4th worker was created
      assert.equal(manager.listWorkers("conv-depth").length, 3);
    } finally {
      await manager.shutdown();
    }

    // 2) Configurable maxSpawnDepth = 1 forwarded through startDaemon
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-depth-daemon-"));
    const daemon = await startDaemon({
      runtimeDir,
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      enableLoopbackMcp: true,
      maxSpawnDepth: 1,
    });
    try {
      const root = await daemon.manager.spawnWorker({
        conversation_id: "conv-d1",
        name: "root",
        prompt: "ready",
      });
      await waitForStatus(daemon.manager, root.worker_id, "idle");

      const childRpc = await runBusCall(daemon.manager, root.worker_id, "conv-d1", "spawn_worker", {
        name: "child",
        prompt: "ready",
      });
      assert.equal(childRpc.result?.isError, undefined);
      const childId = String(childRpc.result?.structuredContent?.worker_id ?? "");
      await waitForStatus(daemon.manager, childId, "idle");

      const blockedRpc = await runBusCall(daemon.manager, childId, "conv-d1", "spawn_worker", {
        name: "grandchild-blocked",
        prompt: "blocked",
      });
      assert.equal(blockedRpc.result?.isError, true);
      assert.equal(
        (blockedRpc.result?.structuredContent?.error as { code?: string })?.code,
        "MAX_SPAWN_DEPTH_EXCEEDED",
      );
      assert.equal(daemon.manager.listWorkers("conv-d1").length, 2);
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("inherits parent mode by default and rejects mode privilege escalation on child workers", async () => {
    const manager = createManager();
    try {
      const planParent = await manager.spawnWorker({
        conversation_id: "conv-mode",
        name: "planner",
        mode: "plan",
        prompt: "ready",
      });
      const editsParent = await manager.spawnWorker({
        conversation_id: "conv-mode",
        name: "editor",
        mode: "accept-edits",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(manager, planParent.worker_id, "idle"),
        waitForStatus(manager, editsParent.worker_id, "idle"),
      ]);

      // Omitted mode inherits parent's restricted mode ("plan"), never escalating to "auto"
      const inheritedRpc = await runBusCall(
        manager,
        planParent.worker_id,
        "conv-mode",
        "spawn_worker",
        {
          name: "plan-child",
          prompt: "ready",
        },
      );
      assert.equal(inheritedRpc.result?.isError, undefined);
      const inheritedId = String(inheritedRpc.result?.structuredContent?.worker_id ?? "");
      await waitForStatus(manager, inheritedId, "idle");
      assert.equal(manager.getWorkerResult(inheritedId, undefined, "conv-mode").mode, "plan");

      // More restrictive mode than parent is allowed (accept-edits -> plan)
      const stricterRpc = await runBusCall(
        manager,
        editsParent.worker_id,
        "conv-mode",
        "spawn_worker",
        {
          name: "stricter-child",
          mode: "plan",
          prompt: "ready",
        },
      );
      assert.equal(stricterRpc.result?.isError, undefined);
      const stricterId = String(stricterRpc.result?.structuredContent?.worker_id ?? "");
      await waitForStatus(manager, stricterId, "idle");
      assert.equal(manager.getWorkerResult(stricterId, undefined, "conv-mode").mode, "plan");

      // Escalating from plan -> auto or always-proceed is rejected
      const escalateAuto = await runBusCall(
        manager,
        planParent.worker_id,
        "conv-mode",
        "spawn_worker",
        {
          name: "escalated-auto",
          mode: "auto",
          prompt: "should-fail",
        },
      );
      assert.equal(escalateAuto.result?.isError, true);
      assert.equal(
        (escalateAuto.result?.structuredContent?.error as { code?: string })?.code,
        "MODE_ESCALATION_DENIED",
      );

      const escalateTurbo = await runBusCall(
        manager,
        editsParent.worker_id,
        "conv-mode",
        "spawn_worker",
        {
          name: "escalated-turbo",
          mode: "always-proceed",
          prompt: "should-fail",
        },
      );
      assert.equal(escalateTurbo.result?.isError, true);
      assert.equal(
        (escalateTurbo.result?.structuredContent?.error as { code?: string })?.code,
        "MODE_ESCALATION_DENIED",
      );

      // Only the 2 parents + 2 allowed children exist
      assert.equal(manager.listWorkers("conv-mode").length, 4);
    } finally {
      await manager.shutdown();
    }
  });
});
