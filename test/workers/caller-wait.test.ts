import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { WaitOptions, WaitResult } from "../../src/workers/worker-wait.ts";
import { createManager, waitForStatus } from "../helpers/worker-test-utils.ts";

const TEST_OPTIONS = { timeout: 10_000 };
const CONVERSATION = "conv-caller-wait";
/** A turn of the mock that runs until cancelled, or far longer than any test takes. */
const BUSY = "[SLOW_TASK]";
const SHORT_TIMEOUT_SEC = 1;

type Manager = ReturnType<typeof createManager>;

async function spawn(manager: Manager, prompt: string, parent?: string): Promise<string> {
  const worker = await manager.spawnWorker({
    conversation_id: CONVERSATION,
    ...(parent ? { parent_worker_id: parent } : {}),
    prompt,
  });
  return worker.worker_id;
}

/** A manager with a worker that is mid-turn, as one that waits always is. */
async function setUp(t: TestContext): Promise<{ manager: Manager; caller: string }> {
  const manager = createManager();
  t.after(() => manager.shutdown());
  return { manager, caller: await spawn(manager, BUSY) };
}

function waitFor(manager: Manager, caller: string, options?: WaitOptions): Promise<WaitResult> {
  return manager.waitForEvent({
    conversationId: CONVERSATION,
    callerWorkerId: caller,
    mode: "all_idle",
    ...options,
  });
}

function ids(result: WaitResult): string[] {
  return result.workers.map((worker) => worker.worker_id);
}

function assertNoWaiters(manager: Manager): void {
  assert.equal(manager.listenerCount("worker_cancelled"), 0);
  assert.equal(manager.listenerCount("main_message"), 0);
}

describe("a wait on behalf of a worker", () => {
  it("has nothing to watch unless the worker spawned something open", TEST_OPTIONS, async (t) => {
    const { manager, caller } = await setUp(t);
    await spawn(manager, BUSY);
    const result = await waitFor(manager, caller);
    assert.equal(result.reason, "no_workers");
    assert.deepEqual(ids(result), []);
  });

  it("watches only what the worker spawned", TEST_OPTIONS, async (t) => {
    const { manager, caller } = await setUp(t);
    const peer = await spawn(manager, "quick");
    const child = await spawn(manager, BUSY, caller);
    await waitForStatus(manager, peer, "idle");
    const result = await waitFor(manager, caller, { mode: "any", timeoutSec: SHORT_TIMEOUT_SEC });
    assert.equal(result.reason, "timeout");
    assert.deepEqual(ids(result), [child]);
    assertNoWaiters(manager);
  });

  it("ends once all it watches are closed", TEST_OPTIONS, async (t) => {
    const { manager, caller } = await setUp(t);
    const child = await spawn(manager, BUSY, caller);
    const waiting = waitFor(manager, caller);
    await manager.closeWorker(child, CONVERSATION);
    assert.equal((await waiting).reason, "no_workers");
    assertNoWaiters(manager);
  });

  it("leaves a message to main for the main chat", TEST_OPTIONS, async (t) => {
    const { manager, caller } = await setUp(t);
    const child = await spawn(manager, BUSY, caller);
    const waiting = waitFor(manager, caller);
    await manager.handlePostMessage(child, "main", "for the main chat");
    await manager.interruptWorker(child, undefined, CONVERSATION);
    assert.equal((await waiting).reason, "all_idle");
    const delivered = await manager.waitForEvent({
      conversationId: CONVERSATION,
      mode: "until_message",
      timeoutSec: SHORT_TIMEOUT_SEC,
    });
    assert.equal(delivered.message?.body, "for the main chat");
  });

  const endings: [string, (manager: Manager, caller: string) => Promise<unknown>][] = [
    ["interrupted", (manager, caller) => manager.interruptWorker(caller, undefined, CONVERSATION)],
    ["closed", (manager, caller) => manager.closeWorker(caller, CONVERSATION)],
  ];
  for (const [ending, end] of endings) {
    it(`ends when the worker is ${ending}`, TEST_OPTIONS, async (t) => {
      const { manager, caller } = await setUp(t);
      await spawn(manager, BUSY, caller);
      const waiting = waitFor(manager, caller);
      await end(manager, caller);
      assert.equal((await waiting).reason, "cancelled");
      assertNoWaiters(manager);
    });
  }
});
