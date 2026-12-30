import assert from "node:assert/strict";
import http from "node:http";
import { describe, it, type TestContext } from "node:test";
import { AcpTimeoutError } from "../src/acp-messages.ts";
import type { LoopbackMcpHandlers } from "../src/bus-tool-calls.ts";
import { LoopbackMcpServer } from "../src/loopback-mcp.ts";
import { MAX_TOOL_RESULT_BYTES, WorkerError, type WorkerResultPayload } from "../src/types.ts";

/** A lost reply, abort or close must fail the test by name rather than hang the run. */
const TEST_OPTIONS = { timeout: 5_000 };

interface ToolReply {
  isError?: boolean;
  structuredContent: Record<string, unknown>;
}

const unused = () => {
  throw new Error("unused");
};

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function stubHandlers(overrides: Partial<LoopbackMcpHandlers>): LoopbackMcpHandlers {
  return {
    postMessage: unused,
    spawnWorker: unused,
    followUpWorker: unused,
    getWorkerResult: unused,
    listWorkers: unused,
    closeWorker: unused,
    ...overrides,
  };
}

function toolCall(name: string, args: Record<string, unknown>): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

async function withBus(
  t: TestContext,
  overrides: Partial<LoopbackMcpHandlers>,
  run: (
    call: (name: string, args: Record<string, unknown>) => Promise<ToolReply>,
    connect: { url: string; headers: Record<string, string> },
  ) => Promise<void>,
): Promise<void> {
  const bus = new LoopbackMcpServer(stubHandlers(overrides));
  const url = await bus.start();
  // Runs even when the test times out, so the listening server cannot keep the process alive.
  t.after(() => bus.close());
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${bus.registerWorker("w-parent")}`,
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const body = toolCall(name, args);
    const res = await fetch(url, { method: "POST", headers, body, signal: t.signal });
    return ((await res.json()) as { result: ToolReply }).result;
  };
  await run(call, { url, headers });
}

function workerResult(finalMessage: string): WorkerResultPayload {
  return {
    worker_id: "w-1",
    conversation_id: "conv-1",
    depth: 1,
    name: "child",
    status: "idle",
    model: "",
    thought_level: "",
    mode: "auto",
    final_message: finalMessage,
    modified_files: [],
    tool_summary: [],
    warnings: [],
    last_seq: 1,
    main_messages: [],
  };
}

describe("telra_bus tool calls", () => {
  it("refuses a blank argument before calling the operation", TEST_OPTIONS, async (t) => {
    const blank = "  ";
    const cases: [string, Record<string, unknown>, string][] = [
      ["post_message", { recipient: blank, body: "hi" }, "recipient"],
      ["spawn_worker", { prompt: blank }, "prompt"],
      ["follow_up_worker", { worker_id: blank, prompt: blank }, "worker_id"],
      ["follow_up_worker", { worker_id: "w-1", prompt: blank }, "prompt"],
      ["get_worker_result", { worker_id: blank }, "worker_id"],
      ["close_worker", { worker_id: blank }, "worker_id"],
    ];
    await withBus(t, {}, async (call) => {
      for (const [name, args, argument] of cases) {
        const reply = await call(name, args);
        assert.equal(reply.isError, true, name);
        assert.deepEqual(reply.structuredContent, {
          error: {
            code: "INVALID_INPUT",
            message: `Invalid argument "${argument}": must not be blank`,
          },
        });
      }
    });
  });

  it("trims worker ids and leaves the prompt as sent", TEST_OPTIONS, async (t) => {
    const seen: unknown[][] = [];
    await withBus(
      t,
      {
        followUpWorker: (...args) => {
          seen.push(args);
          return { worker_id: "w-1", status: "running", mode: "steer", seq: 1 };
        },
      },
      async (call) => {
        await call("follow_up_worker", { worker_id: " w-1 ", prompt: " go on " });
      },
    );
    assert.deepEqual(seen, [["w-parent", "w-1", " go on ", false]]);
  });

  it("reports each kind of failure with its own error body", TEST_OPTIONS, async (t) => {
    const failures = [
      new WorkerError("WORKER_BUSY", "Busy", { worker_id: "w-1" }, 409),
      new AcpTimeoutError("session/prompt", 1),
      new Error("boom"),
    ];
    await withBus(
      t,
      {
        closeWorker: () => {
          throw failures.shift();
        },
      },
      async (call) => {
        const bodies = [];
        for (let i = 0; i < 3; i++) {
          const reply = await call("close_worker", { worker_id: "w-1" });
          assert.equal(reply.isError, true);
          bodies.push(reply.structuredContent.error);
        }
        assert.deepEqual(bodies, [
          { code: "WORKER_BUSY", message: "Busy", details: { worker_id: "w-1" } },
          { code: "ACP_TIMEOUT", message: "ACP request timed out after 1ms: session/prompt" },
          { code: "INTERNAL_ERROR", message: "boom" },
        ]);
      },
    );
  });

  it("marks a refused message as an error result", TEST_OPTIONS, async (t) => {
    await withBus(
      t,
      { postMessage: () => ({ ok: false, delivered: "main_inbox", message_id: "m1" }) },
      async (call) => {
        const reply = await call("post_message", { recipient: "main", body: "hi" });
        assert.equal(reply.isError, true);
        assert.equal(reply.structuredContent.ok, false);
      },
    );
  });

  it(
    "bounds a worker result, keeping the tail only when tail_lines is given",
    TEST_OPTIONS,
    async (t) => {
      const long = `HEAD${"x".repeat(MAX_TOOL_RESULT_BYTES)}TAIL`;
      await withBus(t, { getWorkerResult: () => workerResult(long) }, async (call) => {
        const message = async (args: Record<string, unknown>) => {
          const reply = await call("get_worker_result", { worker_id: "w-1", ...args });
          assert.ok(JSON.stringify(reply).length <= MAX_TOOL_RESULT_BYTES);
          return reply.structuredContent.final_message as string;
        };
        const head = await message({});
        assert.ok(head.startsWith("HEAD") && !head.includes("TAIL"));
        const tail = await message({ tail_lines: 1 });
        assert.ok(tail.endsWith("TAIL") && !tail.includes("HEAD"));
      });
    },
  );

  it(
    "closes a worker spawned after its caller disconnected, and keeps serving",
    TEST_OPTIONS,
    async (t) => {
      const spawning = deferred<AbortSignal>();
      const spawned = deferred<void>();
      const closed = deferred<[string, string]>();
      await withBus(
        t,
        {
          spawnWorker: async (_caller, _input, options) => {
            assert.ok(options?.signal);
            spawning.resolve(options.signal);
            await spawned.promise;
            return {
              worker_id: "w-late",
              name: "late",
              conversation_id: "conv-1",
              depth: 1,
              status: "running",
              warnings: [],
            };
          },
          closeWorker: (callerId, workerId) => {
            closed.resolve([callerId, workerId]);
            throw new WorkerError("WORKER_NOT_FOUND", "Already gone", undefined, 404);
          },
          listWorkers: () => ({ conversation_id: "conv-1", workers: [] }),
        },
        async (call, { url, headers }) => {
          const req = http.request(url, { method: "POST", headers });
          req.on("error", () => {
            // Expected: the request is destroyed before it is answered.
          });
          req.end(toolCall("spawn_worker", { prompt: "slow child task" }));
          const signal = await spawning.promise;
          const aborted = new Promise((resolve) => signal.addEventListener("abort", resolve));
          req.destroy();
          await aborted;
          spawned.resolve(undefined);
          assert.deepEqual(await closed.promise, ["w-parent", "w-late"]);
          const reply = await call("list_workers", {});
          assert.deepEqual(reply.structuredContent, { conversation_id: "conv-1", workers: [] });
        },
      );
    },
  );
});
