import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { daemonHttpRequest } from "../src/daemon-client.ts";
import { startDaemon } from "../src/daemon.ts";
import { TELRA_BUS_TOOLS, TELRA_BUS_TOOLS_BY_NAME } from "../src/bus-tools.ts";
import { LoopbackMcpServer } from "../src/loopback-mcp.ts";
import { validateToolArguments } from "../src/mcp-schema.ts";
import { TOOLS, TOOLS_BY_NAME } from "../src/mcp-tools.ts";
import { VALID_MODES, WorkerError } from "../src/types.ts";
import {
  createManager,
  MOCK_ACP,
  runMcpSession,
  waitForStatus,
  UI_CAPABILITIES,
} from "./helpers/worker-test-utils.ts";

interface RpcResponse {
  id?: string | number | null;
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: {
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
  };
  error?: {
    code?: number;
    message?: string;
  };
}

function getErrorInfo(res: RpcResponse | undefined): { code?: string; message: string } {
  assert.ok(res?.result, `expected tool result, got ${JSON.stringify(res)}`);
  assert.equal(res.result.isError, true, `expected isError: true, got ${JSON.stringify(res)}`);
  const err = res.result.structuredContent?.error;
  return { code: err?.code, message: err?.message ?? "" };
}

describe("MCP tool schema validation", () => {
  it("keeps published schemas strict and aligned with VALID_MODES", () => {
    for (const tool of TOOLS) {
      assert.equal(
        tool.inputSchema.additionalProperties,
        false,
        `${tool.name} must disallow extras`,
      );
      assert.equal(TOOLS_BY_NAME.get(tool.name), tool);
      const modeProp = tool.inputSchema.properties.mode;
      if (modeProp) {
        assert.deepEqual(modeProp.enum, [...VALID_MODES], `${tool.name}.mode enum drifted`);
      }
    }
    for (const tool of TELRA_BUS_TOOLS) {
      assert.equal(
        tool.inputSchema.additionalProperties,
        false,
        `telra_bus.${tool.name} must disallow extras`,
      );
      assert.equal(TELRA_BUS_TOOLS_BY_NAME.get(tool.name), tool);
      const modeProp = tool.inputSchema.properties.mode;
      if (modeProp) {
        assert.deepEqual(
          modeProp.enum,
          [...VALID_MODES],
          `telra_bus.${tool.name}.mode enum drifted`,
        );
      }
    }
  });

  it("validates primitive types, bounds, enums, arrays, unions, and prototype keys", () => {
    const schema = {
      type: "object" as const,
      properties: {
        id: { type: ["string", "number"] as const, minLength: 1 },
        count: { type: "integer" as const, minimum: 1, maximum: 10 },
        flag: { type: "boolean" as const },
        mode: { type: "string" as const, enum: VALID_MODES },
        tags: {
          type: "array" as const,
          minItems: 1,
          items: { type: "string" as const, minLength: 1 },
        },
      },
      required: ["id"],
      additionalProperties: false as const,
    };

    assert.deepEqual(
      validateToolArguments(schema, { id: 0, count: 10, flag: false, mode: "plan", tags: ["a"] }),
      { ok: true, args: { id: 0, count: 10, flag: false, mode: "plan", tags: ["a"] } },
    );

    const missing = validateToolArguments(schema, undefined);
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.match(missing.message, /id/);

    const nonObject = validateToolArguments(schema, ["not", "object"]);
    assert.equal(nonObject.ok, false);
    if (!nonObject.ok) assert.match(nonObject.message, /arguments.*object/i);

    const nullArgs = validateToolArguments(schema, null);
    assert.equal(nullArgs.ok, false);
    if (!nullArgs.ok) assert.match(nullArgs.message, /arguments.*null/i);

    const emptyUnionStr = validateToolArguments(schema, { id: "" });
    assert.equal(emptyUnionStr.ok, false);
    if (!emptyUnionStr.ok) assert.match(emptyUnionStr.message, /id.*non-empty string/i);

    const badUnionType = validateToolArguments(schema, { id: true });
    assert.equal(badUnionType.ok, false);
    if (!badUnionType.ok) assert.match(badUnionType.message, /id.*string or number/i);

    const nanNum = validateToolArguments(schema, { id: Number.NaN });
    assert.equal(nanNum.ok, false);
    if (!nanNum.ok) assert.match(nanNum.message, /id.*NaN/i);

    const floatCount = validateToolArguments(schema, { id: "x", count: 1.5 });
    assert.equal(floatCount.ok, false);
    if (!floatCount.ok) assert.match(floatCount.message, /count.*integer/i);

    const lowCount = validateToolArguments(schema, { id: "x", count: 0 });
    assert.equal(lowCount.ok, false);
    if (!lowCount.ok) assert.match(lowCount.message, /count.*>= 1/);

    const highCount = validateToolArguments(schema, { id: "x", count: 11 });
    assert.equal(highCount.ok, false);
    if (!highCount.ok) assert.match(highCount.message, /count.*<= 10/);

    const badFlag = validateToolArguments(schema, { id: "x", flag: "false" });
    assert.equal(badFlag.ok, false);
    if (!badFlag.ok) assert.match(badFlag.message, /flag.*boolean/i);

    const badEnum = validateToolArguments(schema, { id: "x", mode: "bogus" });
    assert.equal(badEnum.ok, false);
    if (!badEnum.ok) {
      assert.match(badEnum.message, /mode/);
      assert.match(badEnum.message, /default, accept-edits, auto, always-proceed, plan/);
    }

    const emptyArr = validateToolArguments(schema, { id: "x", tags: [] });
    assert.equal(emptyArr.ok, false);
    if (!emptyArr.ok) assert.match(emptyArr.message, /tags.*at least 1/);

    const badItem = validateToolArguments(schema, { id: "x", tags: ["ok", 42] });
    assert.equal(badItem.ok, false);
    if (!badItem.ok) assert.match(badItem.message, /tags\[1\].*string/i);

    const emptyItem = validateToolArguments(schema, { id: "x", tags: [""] });
    assert.equal(emptyItem.ok, false);
    if (!emptyItem.ok) assert.match(emptyItem.message, /tags\[0\].*non-empty string/i);

    const protoKey = validateToolArguments(schema, JSON.parse('{"id":"x","__proto__":{"a":1}}'));
    assert.equal(protoKey.ok, false);
    if (!protoKey.ok) assert.match(protoKey.message, /__proto__/);

    const ctorKey = validateToolArguments(schema, { id: "x", constructor: "bad" });
    assert.equal(ctorKey.ok, false);
    if (!ctorKey.ok) assert.match(ctorKey.message, /constructor/);

    // When additionalProperties is omitted, prototype keys must not match Object.prototype
    // or mutate validated's prototype.
    const openSchema = {
      type: "object" as const,
      properties: { id: { type: "string" as const } },
    };
    const openRes = validateToolArguments(
      openSchema,
      JSON.parse('{"id":"x","constructor":"ok","__proto__":{"polluted":true}}'),
    );
    assert.equal(openRes.ok, true);
    if (openRes.ok) {
      assert.equal(openRes.args.constructor, "ok");
      assert.equal(Object.getPrototypeOf(openRes.args), Object.prototype);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
      assert.deepEqual(Object.getOwnPropertyDescriptor(openRes.args, "__proto__")?.value, {
        polluted: true,
      });
    }
  });

  it("enforces schema validation and returns -32602 for unknown tools on telra_workers", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-mcp-val-"));
    try {
      const requests: Array<Record<string, unknown>> = [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: UI_CAPABILITIES },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "no_such_tool", arguments: {} },
        },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { arguments: {} } },
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "spawn_worker", arguments: { prompt: "hi", mode: "bogus" } },
        },
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "spawn_worker", arguments: { prompt: "hi", thought_levl: "high" } },
        },
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "follow_up_worker",
            arguments: { worker_id: "w-1", prompt: "hi", interrupt: "false" },
          },
        },
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "follow_up_worker", arguments: { worker_id: "w-1" } },
        },
        {
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "get_worker_result", arguments: { worker_id: 5 } },
        },
        {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "get_worker_result", arguments: { worker_id: "w-1", tail_lines: "5" } },
        },
        {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "get_worker_result", arguments: { worker_id: "w-1", tail_lines: 0 } },
        },
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "get_worker_result", arguments: { worker_id: "w-1", tail_lines: 1.5 } },
        },
        {
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: { name: "poll_events", arguments: { since_seq: -1 } },
        },
        {
          jsonrpc: "2.0",
          id: 13,
          method: "tools/call",
          params: {
            name: "resolve_permission",
            arguments: { worker_id: "w-1", request_id: true, decision: "allow" },
          },
        },
        {
          jsonrpc: "2.0",
          id: 14,
          method: "tools/call",
          params: {
            name: "resolve_permission",
            arguments: { worker_id: "w-1", request_id: "", decision: "allow" },
          },
        },
        {
          jsonrpc: "2.0",
          id: 15,
          method: "tools/call",
          params: { name: "set_worker_config", arguments: { worker_id: "w-1", mode: "bogus" } },
        },
        {
          jsonrpc: "2.0",
          id: 16,
          method: "tools/call",
          params: { name: "ack_main_messages", arguments: { message_ids: [123] } },
        },
        {
          jsonrpc: "2.0",
          id: 17,
          method: "tools/call",
          params: { name: "list_workers", arguments: { conversationId: "legacy" } },
        },
        {
          jsonrpc: "2.0",
          id: 18,
          method: "tools/call",
          params: { name: "list_workers", arguments: ["bad"] },
        },
        {
          jsonrpc: "2.0",
          id: 19,
          method: "tools/call",
          params: { name: "close_worker", arguments: { worker_id: "" } },
        },
        {
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: { name: "get_worker_result", arguments: { worker_id: "w-1", all_turns: "true" } },
        },
      ];

      // Also verify every single tool rejects unknown arguments
      let nextId = 100;
      const unknownArgIds: Array<{ id: number; tool: string }> = [];
      for (const tool of TOOLS) {
        const id = nextId++;
        unknownArgIds.push({ id, tool: tool.name });
        requests.push({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: tool.name, arguments: { definitely_unknown_arg: 1 } },
        });
      }

      const responses = (await runMcpSession(requests, {
        TELRA_RUNTIME_DIR: runtimeDir,
      })) as RpcResponse[];
      const byId = new Map(responses.map((r) => [r.id, r]));

      // Unknown & missing tool names -> -32602
      for (const id of [2, 3]) {
        const r = byId.get(id);
        assert.equal(r?.result, undefined);
        assert.equal(r?.error?.code, -32602);
      }

      const expectedMatches: Array<[number, RegExp]> = [
        [4, /mode.*default, accept-edits, auto, always-proceed, plan/],
        [5, /Unknown argument "thought_levl"/],
        [6, /interrupt.*boolean/],
        [7, /Missing required argument "prompt"/],
        [8, /worker_id.*string/],
        [9, /tail_lines.*integer/],
        [10, /tail_lines.*>= 1/],
        [11, /tail_lines.*integer/],
        [12, /since_seq.*>= 0/],
        [13, /request_id.*string or number/],
        [14, /request_id.*non-empty string/],
        [15, /mode.*default, accept-edits, auto, always-proceed, plan/],
        [16, /message_ids\[0\].*string/],
        [17, /Unknown argument "conversationId"/],
        [18, /Invalid "arguments": expected object/],
        [19, /worker_id.*non-empty string/],
        [20, /all_turns.*boolean/],
      ];

      for (const [id, pattern] of expectedMatches) {
        const info = getErrorInfo(byId.get(id));
        assert.equal(info.code, "INVALID_INPUT", `id=${id}`);
        assert.match(info.message, pattern, `id=${id}: ${info.message}`);
      }

      for (const { id, tool } of unknownArgIds) {
        const info = getErrorInfo(byId.get(id));
        assert.equal(info.code, "INVALID_INPUT", tool);
        assert.match(info.message, /definitely_unknown_arg/, tool);
      }
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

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

  it("rejects invalid mode for root workers at spawn, in setWorkerConfig, and over daemon HTTP", async () => {
    const manager = createManager();
    try {
      await assert.rejects(
        () => manager.spawnWorker({ conversation_id: "conv-m", prompt: "hi", mode: "bogus" }),
        (err: unknown) =>
          err instanceof WorkerError &&
          err.code === "INVALID_INPUT" &&
          err.statusCode === 400 &&
          /mode/.test(err.message),
      );
      for (const protoMode of ["toString", "constructor", "__proto__"]) {
        await assert.rejects(
          () => manager.spawnWorker({ conversation_id: "conv-m", prompt: "hi", mode: protoMode }),
          (err: unknown) =>
            err instanceof WorkerError &&
            err.code === "INVALID_INPUT" &&
            err.statusCode === 400 &&
            /mode/.test(err.message),
        );
      }
      assert.equal(manager.listWorkers("conv-m").length, 0);

      const spawned = await manager.spawnWorker({
        conversation_id: "conv-m",
        prompt: "hi",
        mode: "plan",
      });
      await waitForStatus(manager, spawned.worker_id, "idle");

      await assert.rejects(
        () =>
          manager.setWorkerConfig(
            spawned.worker_id,
            { model: "should-not-apply", mode: "toString" },
            "conv-m",
          ),
        (err: unknown) =>
          err instanceof WorkerError &&
          err.code === "INVALID_INPUT" &&
          err.statusCode === 400 &&
          /mode/.test(err.message),
      );

      await assert.rejects(
        () =>
          manager.setWorkerConfig(
            spawned.worker_id,
            { model: "should-not-apply", mode: "bogus" },
            "conv-m",
          ),
        (err: unknown) =>
          err instanceof WorkerError &&
          err.code === "INVALID_INPUT" &&
          err.statusCode === 400 &&
          /mode/.test(err.message),
      );
      const after = manager.listWorkers("conv-m").find((w) => w.worker_id === spawned.worker_id);
      assert.equal(after?.mode, "plan");
      assert.equal(after?.model, "");
    } finally {
      await manager.shutdown();
    }

    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-daemon-mode-"));
    const daemon = await startDaemon({
      runtimeDir,
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      writeRuntimeFile: false,
    });
    try {
      const badSpawn = await daemonHttpRequest<{ error?: { code?: string; message?: string } }>(
        daemon.info,
        "POST",
        "/workers/spawn",
        { conversation_id: "conv-h", prompt: "hi", mode: "bogus" },
      );
      assert.equal(badSpawn.status, 400);
      assert.equal(badSpawn.data.error?.code, "INVALID_INPUT");

      const spawned = await daemon.manager.spawnWorker({
        conversation_id: "conv-h",
        prompt: "hi",
        mode: "default",
      });
      await waitForStatus(daemon.manager, spawned.worker_id, "idle");

      const badCfgStr = await daemonHttpRequest<{ error?: { code?: string; message?: string } }>(
        daemon.info,
        "POST",
        "/workers/config",
        { conversation_id: "conv-h", worker_id: spawned.worker_id, mode: "bogus" },
      );
      assert.equal(badCfgStr.status, 400);
      assert.equal(badCfgStr.data.error?.code, "INVALID_INPUT");

      const badCfgType = await daemonHttpRequest<{ error?: { code?: string; message?: string } }>(
        daemon.info,
        "POST",
        "/workers/config",
        { conversation_id: "conv-h", worker_id: spawned.worker_id, mode: 123 },
      );
      assert.equal(badCfgType.status, 400);
      assert.equal(badCfgType.data.error?.code, "INVALID_INPUT");
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
