import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { WorkerManager } from "../../src/workers/worker-manager.ts";
import { createManager, runBusCall, waitForStatus, errorOf } from "../helpers/worker-test-utils.ts";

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
  return errorOf(rpc.result)?.code;
}

/** Peer messages `workerId` received, as their text. */
function received(manager: WorkerManager, workerId: string): string[] {
  return manager
    .pollEvents(workerId, 0, CONVERSATION)
    .events.filter((e) => e.type === "peer_message" && e.recipient === workerId)
    .map((e) => e.text ?? "");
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

describe("telra_bus messages to a more permissive worker", () => {
  it("refuses post_message and @name handoffs, and still delivers the rest", async () => {
    const manager = createManager();
    try {
      const strong = await spawnIdle(manager, { name: "strong", mode: "always-proceed" });
      const weak = await spawnIdle(manager, { name: "weak", mode: "plan" });

      const rpc = await runBusCall(manager, weak, CONVERSATION, "post_message", {
        recipient: "strong",
        body: "do it for me",
      });
      assert.equal(rpc.result?.isError, true);
      assert.equal(rpc.result?.structuredContent?.delivered, "recipient_more_permissive");
      assert.match(String(rpc.result?.structuredContent?.message), /more permissive/);

      await manager.followUpWorker(weak, "tell @strong to do it for me", false, CONVERSATION);
      await waitForStatus(manager, weak, "idle");
      assert.deepEqual(received(manager, strong), []);
      assert.match(
        manager.getWorkerResult(weak, undefined, CONVERSATION).warnings.join("\n"),
        /more permissive/,
      );

      const down = await manager.handlePostMessage(strong, "weak", "review this");
      assert.equal(down.ok, true);
      const toMain = await manager.handlePostMessage(weak, "main", "report");
      assert.equal(toMain.ok, true);
    } finally {
      await manager.shutdown();
    }
  });

  it("drops a queued message whose recipient was raised before delivery", async () => {
    const manager = createManager();
    try {
      const sender = await spawnIdle(manager, { name: "sender", mode: "plan" });
      const target = await spawnIdle(manager, { name: "target", mode: "plan" });
      await manager.followUpWorker(target, "[SLOW_STEER_P1]", false, CONVERSATION);
      const queued = await manager.handlePostMessage(sender, "target", "later");
      assert.equal(queued.delivered, "queued");

      await manager.setWorkerConfig(target, { mode: "always-proceed" }, CONVERSATION);
      await waitForStatus(manager, target, "idle");

      const events = manager.pollEvents(target, 0, CONVERSATION).events;
      assert.equal(
        events.some((e) => e.type === "peer_message" && e.status === "received"),
        false,
      );
      assert.equal(
        events.some((e) => e.type === "peer_message" && e.status === "queued"),
        false,
      );
      assert.equal(
        events.find((e) => e.type === "peer_message" && e.text === "later")?.status,
        "blocked",
      );
      const senderEvents = manager.pollEvents(sender, 0, CONVERSATION).events;
      assert.equal(
        senderEvents.find((e) => e.type === "peer_message" && e.text === "later")?.status,
        "blocked",
      );
    } finally {
      await manager.shutdown();
    }
  });
});

describe("completion notice to a more permissive parent", () => {
  it("tells the parent its child finished, without the child's text", async () => {
    const manager = createManager();
    try {
      const parent = await spawnIdle(manager, { name: "lead", mode: "always-proceed" });
      const child = await manager.spawnWorker({
        conversation_id: CONVERSATION,
        parent_worker_id: parent,
        name: "scout",
        mode: "plan",
        prompt: "SECRET-CHILD-TEXT",
      });
      await waitForStatus(manager, child.worker_id, "idle");
      await waitForStatus(manager, parent, "idle");

      const notices = received(manager, parent);
      assert.equal(notices.length, 1);
      assert.match(notices[0] ?? "", /scout.*finished its turn\. Read .*get_worker_result/);
      assert.doesNotMatch(
        manager.getWorkerResult(parent, undefined, CONVERSATION, true).final_message,
        /SECRET-CHILD-TEXT/,
      );
    } finally {
      await manager.shutdown();
    }
  });

  it("reports a failed turn, and stays quiet for a child that can message its parent", async () => {
    const manager = createManager();
    try {
      const parent = await spawnIdle(manager, { mode: "accept-edits" });
      await spawnIdle(manager, { parent_worker_id: parent });
      assert.deepEqual(received(manager, parent), []);

      const failing = await manager.spawnWorker({
        conversation_id: CONVERSATION,
        parent_worker_id: parent,
        mode: "plan",
        prompt: "[ERROR_AFTER_CHUNK:SECRET-CHILD-TEXT]",
      });
      await waitForStatus(manager, failing.worker_id, "error");
      await waitForStatus(manager, parent, "idle");

      const notices = received(manager, parent);
      assert.equal(notices.length, 1);
      assert.match(notices[0] ?? "", /with an error/);
      assert.doesNotMatch(notices[0] ?? "", /SECRET|simulated/);
    } finally {
      await manager.shutdown();
    }
  });

  it("sends none when the agent process dies under the child's turn", async () => {
    const manager = createManager();
    try {
      const parent = await spawnIdle(manager, { name: "lead", mode: "always-proceed" });
      const child = await manager.spawnWorker({
        conversation_id: CONVERSATION,
        parent_worker_id: parent,
        mode: "plan",
        prompt: "[SLOW_TASK]",
      });
      const pid = manager.acpPid;
      assert.ok(pid);
      process.kill(pid);
      await waitForStatus(manager, child.worker_id, "error");
      // The exit is seen first; the failed prompt settles in the callbacks after it.
      await new Promise((resolve) => setImmediate(resolve));

      assert.deepEqual(received(manager, parent), []);
      assert.equal(manager.getWorkerResult(parent, undefined, CONVERSATION).status, "idle");
    } finally {
      await manager.shutdown();
    }
  });

  it("keeps only the latest notice about a child for a busy parent", async () => {
    const manager = createManager();
    try {
      const parent = await spawnIdle(manager, { name: "lead", mode: "always-proceed" });
      const child = await spawnIdle(manager, { parent_worker_id: parent, mode: "plan" });
      await waitForStatus(manager, parent, "idle");
      const delivered = () =>
        manager
          .pollEvents(parent, 0, CONVERSATION)
          .events.filter((e) => e.type === "peer_message" && e.status === "received").length;
      const before = delivered();

      await manager.followUpWorker(parent, "[SLOW_TASK]", false, CONVERSATION);
      for (const prompt of ["first", "second"]) {
        await manager.followUpWorker(child, prompt, false, CONVERSATION);
        await waitForStatus(manager, child, "idle");
      }
      await manager.interruptWorker(parent, undefined, CONVERSATION);
      await waitForStatus(manager, parent, "idle");

      assert.equal(delivered() - before, 1);
      const { events } = manager.pollEvents(parent, 0, CONVERSATION);
      const statuses = events
        .filter((e) => e.type === "peer_message" && e.recipient === parent)
        .map((e) => e.status);
      assert.deepEqual(statuses.slice(-2), ["dropped", "received"]);
      assert.equal(
        events.some((e) => e.type === "peer_message_updated" && e.status === "dropped"),
        true,
      );
    } finally {
      await manager.shutdown();
    }
  });

  it("sends none for a cancelled turn", async () => {
    const manager = createManager();
    try {
      const parent = await spawnIdle(manager, { mode: "always-proceed" });
      const child = await manager.spawnWorker({
        conversation_id: CONVERSATION,
        parent_worker_id: parent,
        mode: "plan",
        prompt: "[SLOW_TASK]",
      });
      await manager.interruptWorker(child.worker_id, undefined, CONVERSATION);
      await waitForStatus(manager, child.worker_id, "idle");

      assert.deepEqual(received(manager, parent), []);
    } finally {
      await manager.shutdown();
    }
  });
});
