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
