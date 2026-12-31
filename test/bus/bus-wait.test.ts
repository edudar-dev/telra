import assert from "node:assert/strict";
import http from "node:http";
import { describe, it, type TestContext } from "node:test";
import { MAX_BUS_WAIT_TIMEOUT_SEC, type BusWaitResult } from "../../src/types.ts";
import {
  createManager,
  errorOf,
  runBusCall,
  waitForStatus,
  type BusToolRpcResponse,
} from "../helpers/worker-test-utils.ts";

const TEST_OPTIONS = { timeout: 10_000 };
const CONVERSATION = "conv-wait";
/** A turn of the mock that runs until cancelled, or else ends by itself after 5 s. */
const BUSY = "[SLOW_TASK]";
const SHORT_TIMEOUT_SEC = 1;

type Manager = ReturnType<typeof createManager>;

async function setUp(t: TestContext): Promise<{ manager: Manager; caller: string }> {
  const manager = createManager();
  t.after(() => manager.shutdown());
  const caller = await spawn(manager, "ready");
  await waitForStatus(manager, caller, "idle");
  return { manager, caller };
}

async function spawn(
  manager: Manager,
  prompt: string,
  parent?: string,
  conversationId = CONVERSATION,
): Promise<string> {
  const worker = await manager.spawnWorker({
    conversation_id: conversationId,
    ...(parent ? { parent_worker_id: parent } : {}),
    prompt,
  });
  return worker.worker_id;
}

function resultOf(rpc: BusToolRpcResponse): BusWaitResult {
  assert.equal(rpc.result?.isError, undefined, JSON.stringify(rpc));
  return rpc.result?.structuredContent as unknown as BusWaitResult;
}

async function wait(
  manager: Manager,
  caller: string,
  args: Record<string, unknown>,
): Promise<BusWaitResult> {
  return resultOf(await runBusCall(manager, caller, CONVERSATION, "wait_for_workers", args));
}

/** Resolves once a wait starts, or stops, listening for its caller's cancellation. */
function listenerChange(manager: Manager, change: "newListener" | "removeListener"): Promise<void> {
  return new Promise((resolve) => {
    const onChange = (event: string | symbol) => {
      if (event !== "worker_cancelled") return;
      manager.off(change, onChange);
      resolve();
    };
    manager.on(change, onChange);
  });
}

/** Where `workerId` reaches telra_bus, and the headers that say it is that worker. */
async function busEndpoint(
  manager: Manager,
  workerId: string,
): Promise<{ url: string; headers: Record<string, string> }> {
  await manager.followUpWorker(workerId, "[BUS_ENDPOINT]", false, CONVERSATION);
  await waitForStatus(manager, workerId, "idle");
  const { final_message: reply } = manager.getWorkerResult(workerId, undefined, CONVERSATION);
  const { url, headers } = JSON.parse(reply) as {
    url: string;
    headers: { name: string; value: string }[];
  };
  return {
    url,
    headers: {
      "Content-Type": "application/json",
      ...Object.fromEntries(headers.map((header) => [header.name, header.value])),
    },
  };
}

/** Has `caller` start a wait, and resolves once it is listening; `ended` is its turn's end. */
async function startWait(
  manager: Manager,
  caller: string,
  args: Record<string, unknown> = {},
): Promise<{ ended: Promise<void> }> {
  const listening = listenerChange(manager, "newListener");
  // The watched workers settle their own prompts, so look for the caller's.
  const settled = new Promise<void>((resolve) => {
    const onSettled = (workerId: string) => {
      if (workerId !== caller) return;
      manager.off("prompt_settled", onSettled);
      resolve();
    };
    manager.on("prompt_settled", onSettled);
  });
  const call = `[BUS_CALL:wait_for_workers:${JSON.stringify(args)}]`;
  await manager.followUpWorker(caller, call, false, CONVERSATION);
  await listening;
  return { ended: settled };
}

/** The reply to a wait that `startWait` started, once the caller's turn has ended. */
async function replyTo(
  manager: Manager,
  caller: string,
  { ended }: { ended: Promise<void> },
): Promise<BusWaitResult> {
  await ended;
  const { final_message: reply } = manager.getWorkerResult(caller, undefined, CONVERSATION);
  return resultOf(JSON.parse(reply) as BusToolRpcResponse);
}

function ids(result: BusWaitResult): string[] {
  return result.workers.map((worker) => worker.worker_id).sort();
}

function assertNoWaiters(manager: Manager): void {
  assert.equal(manager.listenerCount("worker_cancelled"), 0);
}

describe("telra_bus wait_for_workers", () => {
  it("returns in mode any once one watched worker is idle", TEST_OPTIONS, async (t) => {
    const { manager, caller } = await setUp(t);
    const first = await spawn(manager, BUSY, caller);
    const second = await spawn(manager, BUSY, caller);
    const waiting = await startWait(manager, caller);
    await manager.interruptWorker(second, undefined, CONVERSATION);
    const result = await replyTo(manager, caller, waiting);
    assert.equal(result.reason, "settled");
    assert.equal(result.worker_id, second);
    assert.deepEqual(ids(result), [first, second].sort());
    assertNoWaiters(manager);
  });

  it(
    "waits in mode all_idle for the descendants of the listed workers",
    TEST_OPTIONS,
    async (t) => {
      const { manager, caller } = await setUp(t);
      const child = await spawn(manager, "quick", caller);
      const grandchild = await spawn(manager, BUSY, child);
      const unlisted = await spawn(manager, BUSY, caller);
      await waitForStatus(manager, child, "idle");
      const waiting = await startWait(manager, caller, { mode: "all_idle", worker_ids: [child] });
      await manager.interruptWorker(grandchild, undefined, CONVERSATION);
      const result = await replyTo(manager, caller, waiting);
      assert.equal(result.reason, "settled");
      assert.deepEqual(ids(result), [child, grandchild].sort());
      assert.ok(!ids(result).includes(unlisted));
    },
  );

  it("returns a worker's error", TEST_OPTIONS, async (t) => {
    const { manager, caller } = await setUp(t);
    await spawn(manager, BUSY, caller);
    const failing = await spawn(manager, "[ERROR_AFTER_CHUNK:boom]", caller);
    await waitForStatus(manager, failing, "error");
    const result = await wait(manager, caller, { mode: "all_idle" });
    assert.equal(result.reason, "worker_error");
    assert.equal(result.worker_id, failing);
  });

  it("times out while a worker is still running", TEST_OPTIONS, async (t) => {
    const { manager, caller } = await setUp(t);
    const child = await spawn(manager, BUSY, caller);
    const result = await wait(manager, caller, { timeout_seconds: SHORT_TIMEOUT_SEC });
    assert.equal(result.reason, "timeout");
    assert.deepEqual(ids(result), [child]);
    assertNoWaiters(manager);
  });

  it("refuses workers the caller did not spawn", TEST_OPTIONS, async (t) => {
    const { manager, caller } = await setUp(t);
    const peer = await spawn(manager, "ready");
    const stranger = await spawn(manager, "ready", undefined, "conv-other");
    const refusals: [string, string][] = [
      [peer, "NOT_A_DESCENDANT"],
      [caller, "NOT_A_DESCENDANT"],
      [stranger, "WORKER_NOT_FOUND"],
      ["missing", "WORKER_NOT_FOUND"],
    ];
    for (const [workerId, code] of refusals) {
      const args = { worker_ids: [workerId] };
      const rpc = await runBusCall(manager, caller, CONVERSATION, "wait_for_workers", args);
      assert.equal(errorOf(rpc.result)?.code, code, workerId);
    }
  });

  it("refuses arguments outside its schema", TEST_OPTIONS, async (t) => {
    const { manager, caller } = await setUp(t);
    const refused = [
      { mode: "until_message" },
      { worker_ids: [] },
      { timeout_seconds: 0 },
      { timeout_seconds: MAX_BUS_WAIT_TIMEOUT_SEC + 1 },
    ];
    for (const args of refused) {
      const rpc = await runBusCall(manager, caller, CONVERSATION, "wait_for_workers", args);
      assert.equal(errorOf(rpc.result)?.code, "INVALID_INPUT", JSON.stringify(args));
    }
  });

  it("ends when the caller is interrupted", TEST_OPTIONS, async (t) => {
    const { manager, caller } = await setUp(t);
    await spawn(manager, BUSY, caller);
    const waiting = await startWait(manager, caller);
    await manager.interruptWorker(caller, undefined, CONVERSATION);
    assert.equal((await replyTo(manager, caller, waiting)).reason, "cancelled");
    assertNoWaiters(manager);
  });

  it("drops the wait of a caller that disconnects", TEST_OPTIONS, async (t) => {
    const { manager, caller } = await setUp(t);
    const child = await spawn(manager, BUSY, caller);
    const { url, headers } = await busEndpoint(manager, caller);
    const listening = listenerChange(manager, "newListener");
    const request = http.request(url, { method: "POST", headers });
    request.on("error", () => {
      // Expected: the request is destroyed before it is answered.
    });
    request.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "wait_for_workers", arguments: {} },
      }),
    );
    await listening;
    const dropped = listenerChange(manager, "removeListener");
    request.destroy();
    await dropped;
    assertNoWaiters(manager);
    // The child ending would also have ended the wait, so it must not have by now.
    const summary = manager.listWorkers(CONVERSATION).find((w) => w.worker_id === child);
    assert.equal(summary?.status, "running");
  });
});
