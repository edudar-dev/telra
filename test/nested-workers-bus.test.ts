import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { startDaemon } from "../src/daemon.ts";
import { LoopbackMcpServer, TELRA_BUS_TOOLS } from "../src/loopback-mcp.ts";
import { WorkerError } from "../src/types.ts";
import { createManager, MOCK_ACP, waitForStatus } from "./helpers/worker-test-utils.ts";

interface BusToolRpcResponse {
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    tools?: Array<{ name: string }>;
  };
  error?: {
    code?: number;
    message?: string;
  };
}

async function runBusCall(
  manager: ReturnType<typeof createManager>,
  workerId: string,
  conversationId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<BusToolRpcResponse> {
  await manager.followUpWorker(
    workerId,
    `[BUS_CALL:${toolName}:${JSON.stringify(args)}]`,
    false,
    conversationId,
  );
  await waitForStatus(manager, workerId, "idle");
  const result = manager.getWorkerResult(workerId, undefined, conversationId);
  const lastChunk = result.final_message.split("\n\n").at(-1) ?? "";
  return JSON.parse(lastChunk) as BusToolRpcResponse;
}

describe("LoopbackMcpServer unit tests", () => {
  it("exposes all worker management tools and formats validation and WorkerError responses", async () => {
    const bus = new LoopbackMcpServer({
      postMessage: async () => ({
        ok: true,
        delivered: "main_inbox",
        message_id: "m1",
        resolved_worker_id: "main",
        resolved_name: "main",
      }),
      spawnWorker: async () => {
        throw new WorkerError("MAX_SPAWN_DEPTH_EXCEEDED", "Depth limit reached", {
          max_spawn_depth: 2,
        });
      },
      followUpWorker: async () => ({
        worker_id: "w-1",
        status: "running",
        mode: "prompt",
        seq: 2,
      }),
      getWorkerResult: async () => {
        throw new WorkerError("WORKER_NOT_FOUND", "Missing worker", undefined, 404);
      },
      listWorkers: async () => ({ conversation_id: "conv-1", workers: [] }),
      closeWorker: async (_callerId, workerId) => ({ worker_id: workerId, status: "closed" }),
    });

    const url = await bus.start();
    const token = bus.registerWorker("w-caller");
    const post = async (body: unknown, auth = `Bearer ${token}`) => {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(auth ? { Authorization: auth } : {}),
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as BusToolRpcResponse };
    };

    try {
      const unauth = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "");
      assert.equal(unauth.status, 401);

      const listed = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      assert.equal(listed.status, 200);
      assert.deepEqual(
        listed.json.result?.tools?.map((t) => t.name),
        TELRA_BUS_TOOLS.map((t) => t.name),
      );

      // Missing required prompt -> structured INVALID_INPUT error
      const badSpawn = await post({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "spawn_worker", arguments: { name: "empty" } },
      });
      assert.equal(badSpawn.json.result?.isError, true);
      assert.equal(
        (badSpawn.json.result?.structuredContent?.error as { code?: string })?.code,
        "INVALID_INPUT",
      );

      // WorkerError propagation -> structured error payload
      const depthErr = await post({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "spawn_worker", arguments: { prompt: "hi" } },
      });
      assert.equal(depthErr.json.result?.isError, true);
      assert.equal(
        (depthErr.json.result?.structuredContent?.error as { code?: string })?.code,
        "MAX_SPAWN_DEPTH_EXCEEDED",
      );

      // Unknown tool -> JSON-RPC -32602 Invalid params protocol error
      const unknown = await post({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "does_not_exist", arguments: {} },
      });
      assert.equal(unknown.json.result, undefined);
      assert.equal(unknown.json.error?.code, -32602);
      assert.match(unknown.json.error?.message ?? "", /does_not_exist/);
    } finally {
      await bus.close();
    }
  });
});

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
