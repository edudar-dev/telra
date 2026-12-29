import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { WorkerManager } from "../src/worker-manager.ts";
import { createManager, runBusCall, waitForStatus } from "./helpers/worker-test-utils.ts";

const CONVERSATION = "conv-limits";

async function spawnIdle(
  manager: WorkerManager,
  input: Omit<Parameters<WorkerManager["spawnWorker"]>[0], "prompt" | "conversation_id">,
): Promise<string> {
  const worker = await manager.spawnWorker({
    conversation_id: CONVERSATION,
    prompt: "ready",
    ...input,
  });
  await waitForStatus(manager, worker.worker_id, "idle");
  return worker.worker_id;
}

async function errorCode(
  manager: WorkerManager,
  callerId: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<string | undefined> {
  const rpc = await runBusCall(manager, callerId, CONVERSATION, tool, args);
  return (rpc.result?.structuredContent?.error as { code?: string } | undefined)?.code;
}

async function withTree(
  run: (tree: { root: string; inside: string; outside: string }) => Promise<void>,
): Promise<void> {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "telra-limits-")));
  const tree = {
    root: path.join(base, "root"),
    inside: path.join(base, "root", "inside"),
    outside: path.join(base, "root-outside"),
  };
  fs.mkdirSync(tree.inside, { recursive: true });
  fs.mkdirSync(tree.outside);
  try {
    await run(tree);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

describe("telra_bus child working directory", () => {
  it("accepts the parent's directory and below, and refuses anywhere else", async () => {
    await withTree(async ({ root, inside, outside }) => {
      fs.symlinkSync(outside, path.join(root, "escape"), "junction");
      const manager = createManager();
      try {
        const parent = await spawnIdle(manager, { cwd: root });
        for (const cwd of [outside, "..", "escape"]) {
          assert.equal(
            await errorCode(manager, parent, "spawn_worker", { prompt: "no", cwd }),
            "CWD_OUTSIDE_PARENT",
            cwd,
          );
        }
        assert.equal(
          await errorCode(manager, parent, "spawn_worker", { prompt: "no", cwd: "missing" }),
          "INVALID_INPUT",
        );
        assert.equal(manager.listWorkers(CONVERSATION).length, 1);
        for (const cwd of [root, inside, "inside", undefined]) {
          assert.equal(
            await errorCode(manager, parent, "spawn_worker", { prompt: "ok", cwd }),
            undefined,
            cwd,
          );
        }
        // The main agent is not limited.
        await spawnIdle(manager, { cwd: outside });
      } finally {
        await manager.shutdown();
      }
    });
  });
});

describe("telra_bus follow_up_worker and close_worker", () => {
  it("reach only the caller's descendants, even past a pruned intermediate", async () => {
    const manager = createManager({ maxClosedWorkers: 0 });
    try {
      const root = await spawnIdle(manager, { name: "root" });
      const sibling = await spawnIdle(manager, { name: "sibling" });
      const child = await spawnIdle(manager, { name: "child", parent_worker_id: root });
      const grandchild = await spawnIdle(manager, { name: "grand", parent_worker_id: child });

      for (const [caller, target] of [
        [root, sibling],
        [child, root],
        [grandchild, child],
        [root, root],
      ] as const) {
        assert.equal(
          await errorCode(manager, caller, "close_worker", { worker_id: target }),
          "NOT_A_DESCENDANT",
        );
      }
      assert.equal(
        await errorCode(manager, child, "follow_up_worker", { worker_id: root, prompt: "x" }),
        "NOT_A_DESCENDANT",
      );

      await manager.closeWorker(child, CONVERSATION);
      assert.equal(
        await errorCode(manager, root, "follow_up_worker", { worker_id: grandchild, prompt: "x" }),
        undefined,
      );
      await waitForStatus(manager, grandchild, "idle");
      assert.equal(
        await errorCode(manager, root, "close_worker", { worker_id: grandchild }),
        undefined,
      );
    } finally {
      await manager.shutdown();
    }
  });

  it("refuses to follow up a descendant since raised to a more permissive mode", async () => {
    const manager = createManager();
    try {
      const parent = await spawnIdle(manager, { mode: "plan" });
      const child = await spawnIdle(manager, { parent_worker_id: parent });
      await manager.setWorkerConfig(child, { mode: "always-proceed" }, CONVERSATION);

      assert.equal(
        await errorCode(manager, parent, "follow_up_worker", { worker_id: child, prompt: "x" }),
        "MODE_ESCALATION_DENIED",
      );
      assert.equal(
        await errorCode(manager, parent, "close_worker", { worker_id: child }),
        undefined,
      );
    } finally {
      await manager.shutdown();
    }
  });
});
