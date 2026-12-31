import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkerEvent } from "../../src/types.ts";
import { MemoryWorkerStore } from "../helpers/memory-worker-store.ts";
import { createManager, delay, runBusCall, waitForStatus } from "../helpers/worker-test-utils.ts";

const CONVERSATION = "conv-resume";
const EXIT_POLL_MS = 10;
const EXIT_TIMEOUT_MS = 3_000;

/** Spawns a configured worker and waits for its first turn to end. */
async function spawnIdle(manager: ReturnType<typeof createManager>, mode?: string) {
  const { worker_id: id } = await manager.spawnWorker({
    conversation_id: CONVERSATION,
    prompt: "hello",
    model: "model-a",
    thought_level: "high",
    mode,
  });
  await waitForStatus(manager, id, "idle");
  return id;
}

/** The message of the next turn to fail, which follows the worker's `error` status. */
function nextTurnError(manager: ReturnType<typeof createManager>): Promise<string> {
  return new Promise((resolve) => {
    const onEvent = (_workerId: string, event: WorkerEvent) => {
      if (event.type !== "error") return;
      manager.off("worker_event", onEvent);
      resolve(event.text ?? "");
    };
    manager.on("worker_event", onEvent);
  });
}

/** Kills the agent process and waits for the manager to notice. */
async function killAgent(manager: ReturnType<typeof createManager>): Promise<void> {
  const pid = manager.acpPid;
  assert.ok(pid, "an agent process is running");
  process.kill(pid, "SIGKILL");
  const deadline = Date.now() + EXIT_TIMEOUT_MS;
  while (manager.acpPid === pid) {
    assert.ok(Date.now() < deadline, "the agent process exit went unnoticed");
    await delay(EXIT_POLL_MS);
  }
}

/** Spawns a worker, restarts the manager, and returns the new one with the worker's id. */
async function restoreOne(mode?: string, store = new MemoryWorkerStore()) {
  const before = createManager({ store });
  const id = await spawnIdle(before, mode);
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

describe("resuming workers after the agent process exits", () => {
  it("resumes an idle worker's session with its settings and peer tools", async () => {
    const manager = createManager();
    try {
      const id = await spawnIdle(manager, "plan");
      await killAgent(manager);
      assert.equal(manager.acpPid, null, "nothing restarts until asked");
      assert.equal(
        await answerTo(manager, id, "[REPORT_CONFIG_ORDER]"),
        "ORDER:model=model-a,thought_level=high,mode=plan",
      );
      const reply = await runBusCall(manager, id, CONVERSATION, "post_message", {
        recipient: "main",
        body: "back",
      });
      assert.equal(reply.result?.isError ?? false, false);
    } finally {
      await manager.shutdown();
    }
  });

  it("resumes after another worker's spawn has restarted the agent", async () => {
    const manager = createManager();
    try {
      const id = await spawnIdle(manager);
      await killAgent(manager);
      await spawnIdle(manager);
      assert.equal(await answerTo(manager, id, "still here?"), "echo:still here?");
    } finally {
      await manager.shutdown();
    }
  });

  it("ends the running turn in error and resumes on the next one", async () => {
    const manager = createManager();
    try {
      const id = await spawnIdle(manager);
      await manager.followUpWorker(id, "[SLOW_TASK]");
      await killAgent(manager);
      await waitForStatus(manager, id, "error");
      assert.match(manager.getWorkerResult(id).error ?? "", /ACP process exited/);
      assert.equal(await answerTo(manager, id, "carry on"), "echo:carry on");
    } finally {
      await manager.shutdown();
    }
  });

  it("runs a follow-up whose interrupt was cut short by the exit", async () => {
    const manager = createManager();
    try {
      const id = await spawnIdle(manager);
      await manager.followUpWorker(id, "[SLOW_TASK] [IGNORE_CANCEL]");
      const followUp = manager.followUpWorker(id, "carry on", true);
      await killAgent(manager);
      await followUp;
      await waitForStatus(manager, id, "idle");
      assert.equal(manager.getWorkerResult(id).final_message.split("\n\n").at(-1), "echo:carry on");
    } finally {
      await manager.shutdown();
    }
  });

  it("stays detached when the agent exits during a resume", {
    timeout: EXIT_TIMEOUT_MS * 3,
  }, async () => {
    const store = new MemoryWorkerStore();
    const { manager, id } = await restoreOne(undefined, store);
    await manager.shutdown();
    const saved = store.workers.get(id);
    assert.ok(saved);
    // No mode, whose failure alone would fail the resume.
    store.workers.set(id, { ...saved, thoughtLevel: "exit-agent", mode: "" });

    const dying = createManager({ store });
    await dying.start();
    try {
      for (const prompt of ["first", "second"]) {
        const failure = nextTurnError(dying);
        await dying.followUpWorker(id, prompt);
        assert.match(await failure, /exited while resuming/);
      }
    } finally {
      await dying.shutdown();
    }
  });
});
