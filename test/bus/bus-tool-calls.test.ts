import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { describe, it, type TestContext } from "node:test";
import { AcpTimeoutError } from "../../src/acp/acp-messages.ts";
import type { LoopbackMcpHandlers } from "../../src/bus/bus-tool-calls.ts";
import { LoopbackMcpServer } from "../../src/bus/loopback-mcp.ts";
import { MAX_TOOL_RESULT_BYTES, WorkerError, type WorkerResultPayload } from "../../src/types.ts";
import { TELRA_BUS_TOOLS } from "../../src/bus/bus-tools.ts";
import {
  type BusToolRpcResponse,
  getErrorInfo,
  type RpcResponse,
  errorOf,
} from "../helpers/worker-test-utils.ts";

/** A lost reply, abort or close must fail the test by name rather than hang the run. */
const TEST_OPTIONS = { timeout: 5_000 };

interface ToolReply {
  isError?: boolean;
  content: { text: string }[];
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
    waitForWorkers: unused,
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
        assert.deepEqual(errorOf(reply), {
          code: "INVALID_INPUT",
          message: `Invalid argument "${argument}": must not be blank`,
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
          bodies.push(errorOf(reply));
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
              session_id: "s-late",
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

describe("LoopbackMcpServer wait_for_workers", () => {
  it("aborts the wait of a caller that disconnects, and keeps serving", TEST_OPTIONS, async (t) => {
    const waiting = deferred<AbortSignal>();
    await withBus(
      t,
      {
        waitForWorkers: async (_caller, _input, options) => {
          assert.ok(options?.signal);
          const aborted = once(options.signal, "abort");
          waiting.resolve(options.signal);
          await aborted;
          return { reason: "timeout", workers: [] };
        },
        listWorkers: () => ({ conversation_id: "conv-1", workers: [] }),
      },
      async (call, { url, headers }) => {
        const req = http.request(url, { method: "POST", headers });
        req.on("error", () => {
          // Expected: the request is destroyed before it is answered.
        });
        req.end(toolCall("wait_for_workers", {}));
        const signal = await waiting.promise;
        const aborted = once(signal, "abort");
        req.destroy();
        await aborted;
        const reply = await call("list_workers", {});
        assert.deepEqual(reply.structuredContent, { conversation_id: "conv-1", workers: [] });
      },
    );
  });
});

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
      waitForWorkers: async () => ({ reason: "no_workers", workers: [] }),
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
      assert.equal(errorOf(badSpawn.json.result)?.code, "INVALID_INPUT");

      // WorkerError propagation -> structured error payload
      const depthErr = await post({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "spawn_worker", arguments: { prompt: "hi" } },
      });
      assert.equal(depthErr.json.result?.isError, true);
      assert.equal(errorOf(depthErr.json.result)?.code, "MAX_SPAWN_DEPTH_EXCEEDED");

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

describe("telra_bus schema validation", () => {
  it("enforces schema validation and returns -32602 for unknown tools on telra_bus", async () => {
    const seen: string[] = [];
    const bus = new LoopbackMcpServer({
      postMessage: async (_sender, recipient, body) => {
        seen.push(`post_message:${recipient}:${body}`);
        return { ok: true, delivered: "main_inbox", message_id: "m1" };
      },
      spawnWorker: async (_caller, input) => {
        seen.push(`spawn_worker:${input.mode ?? ""}`);
        return {
          worker_id: "w-child",
          name: "child",
          conversation_id: "conv-1",
          session_id: "s-child",
          depth: 1,
          status: "running",
          warnings: [],
        };
      },
      followUpWorker: async (_caller, workerId, _prompt, interrupt) => {
        seen.push(`follow_up_worker:${workerId}:${String(interrupt)}`);
        return { worker_id: workerId, status: "running", mode: "steer", seq: 1 };
      },
      getWorkerResult: async (_caller, workerId, tailLines, allTurns) => {
        seen.push(`get_worker_result:${workerId}:${String(tailLines)}:${String(allTurns)}`);
        return {
          worker_id: workerId,
          conversation_id: "conv-1",
          depth: 1,
          name: "child",
          status: "idle",
          model: "",
          thought_level: "",
          mode: "auto",
          final_message: "ok",
          modified_files: [],
          tool_summary: [],
          warnings: [],
          last_seq: 1,
          main_messages: [],
        };
      },
      listWorkers: async () => ({ conversation_id: "conv-1", workers: [] }),
      waitForWorkers: () => ({ reason: "no_workers", workers: [] }),
      closeWorker: async (_caller, workerId) => ({ worker_id: workerId, status: "closed" }),
    });

    const url = await bus.start();
    const token = bus.registerWorker("w-parent");
    const call = async (id: number, params: Record<string, unknown>): Promise<RpcResponse> => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }),
      });
      return (await res.json()) as RpcResponse;
    };

    try {
      const unknown = await call(1, { name: "nope", arguments: {} });
      assert.equal(unknown.result, undefined);
      assert.equal(unknown.error?.code, -32602);

      const missingName = await call(2, { name: 123, arguments: {} });
      assert.equal(missingName.result, undefined);
      assert.equal(missingName.error?.code, -32602);

      const cases: Array<[number, Record<string, unknown>, RegExp]> = [
        [3, { name: "spawn_worker", arguments: { prompt: "hi", mode: "bogus" } }, /mode.*default/],
        [
          4,
          { name: "spawn_worker", arguments: { prompt: "hi", thought_levl: "high" } },
          /thought_levl/,
        ],
        [
          5,
          {
            name: "follow_up_worker",
            arguments: { worker_id: "w-1", prompt: "hi", interrupt: "false" },
          },
          /interrupt.*boolean/,
        ],
        [6, { name: "get_worker_result", arguments: { worker_id: 5 } }, /worker_id.*string/],
        [
          7,
          { name: "get_worker_result", arguments: { worker_id: "w-1", tail_lines: "5" } },
          /tail_lines.*integer/,
        ],
        [
          8,
          { name: "get_worker_result", arguments: { worker_id: "w-1", tail_lines: 0 } },
          /tail_lines.*>= 1/,
        ],
        [
          9,
          { name: "get_worker_result", arguments: { worker_id: "w-1", tail_lines: 1.5 } },
          /tail_lines.*integer/,
        ],
        [
          10,
          { name: "post_message", arguments: { recipient: "   ", body: "hi" } },
          /recipient.*blank/,
        ],
        [11, { name: "post_message", arguments: { recipient: "main", body: 42 } }, /body.*string/],
        [12, { name: "list_workers", arguments: { extra: true } }, /Unknown argument "extra"/],
        [13, { name: "close_worker", arguments: { worker_id: 99 } }, /worker_id.*string/],
        [14, { name: "list_workers", arguments: null }, /Invalid "arguments": expected object/],
        [
          15,
          { name: "get_worker_result", arguments: { worker_id: "w-1", all_turns: "true" } },
          /all_turns.*boolean/,
        ],
      ];

      for (const [id, params, pattern] of cases) {
        const info = getErrorInfo(await call(id, params));
        assert.equal(info.code, "INVALID_INPUT", `id=${id}`);
        assert.match(info.message, pattern, `id=${id}: ${info.message}`);
      }

      // None of the invalid calls should have invoked handlers.
      assert.deepEqual(seen, []);

      // Valid calls still succeed cleanly.
      const okFollow = await call(20, {
        name: "follow_up_worker",
        arguments: { worker_id: "w-1", prompt: "go" },
      });
      assert.equal(okFollow.result?.isError, undefined);
      const okResult = await call(21, {
        name: "get_worker_result",
        arguments: { worker_id: "w-1", tail_lines: 2 },
      });
      assert.equal(okResult.result?.isError, undefined);
      const okAllTurns = await call(22, {
        name: "get_worker_result",
        arguments: { worker_id: "w-1", all_turns: true },
      });
      assert.equal(okAllTurns.result?.isError, undefined);
      assert.deepEqual(seen, [
        "follow_up_worker:w-1:false",
        "get_worker_result:w-1:2:false",
        "get_worker_result:w-1:undefined:true",
      ]);
    } finally {
      await bus.close();
    }
  });
});
