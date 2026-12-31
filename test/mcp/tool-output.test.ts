import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TELRA_BUS_TOOLS_BY_NAME, TELRA_BUS_TOOLS } from "../../src/bus/bus-tools.ts";
import type { ToolDefinition } from "../../src/mcp/mcp-schema.ts";
import { TOOLS, TOOLS_BY_NAME, toolsFor } from "../../src/mcp/mcp-tools.ts";
import type { WorkerManager } from "../../src/workers/worker-manager.ts";
import { startTestDaemon } from "../helpers/daemon-test-utils.ts";
import { schemaViolations } from "../helpers/output-schema.ts";
import {
  createManager,
  runBusCall,
  runMcpSession,
  UI_CAPABILITIES,
  waitForStatus,
} from "../helpers/worker-test-utils.ts";

const CONVERSATION = "conv-output";

type Result = Record<string, unknown>;

function assertConforms(tools: Map<string, ToolDefinition>, name: string, result: Result): void {
  const schema = tools.get(name)?.outputSchema;
  assert.ok(schema, `${name} has no outputSchema`);
  assert.deepEqual(schemaViolations(schema, result), [], name);
}

async function spawn(manager: WorkerManager, prompt: string, status: "idle" | "needs_permission") {
  const worker = await manager.spawnWorker({ conversation_id: CONVERSATION, prompt });
  await waitForStatus(manager, worker.worker_id, status);
  return worker.worker_id;
}

describe("output schema declarations", () => {
  it("cover the model-visible and worker-visible tools only", () => {
    const declaring = (tools: readonly ToolDefinition[]) =>
      tools.filter((tool) => tool.outputSchema).map((tool) => tool.name);
    assert.deepEqual(
      declaring(TOOLS),
      toolsFor("plain").map((tool) => tool.name),
    );
    assert.deepEqual(
      declaring(TELRA_BUS_TOOLS),
      TELRA_BUS_TOOLS.map((tool) => tool.name),
    );
  });
});

describe("schema violations", () => {
  it("are found for every way a shape can change", () => {
    const schema = TOOLS_BY_NAME.get("close_worker")?.outputSchema;
    assert.ok(schema);
    assert.deepEqual(schemaViolations(schema, { worker_id: 1, status: "gone", extra: true }), [
      "$.worker_id: expected string, got integer",
      '$.status: "gone" is not one of starting, running, steering, needs_permission, idle, error, closed',
      "$.extra: undeclared",
    ]);
    assert.deepEqual(schemaViolations(schema, { worker_id: "w" }), ["$.status: missing"]);
  });
});

describe("telra_workers results", () => {
  it("match their output schemas", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    const { manager } = daemon;
    let lastText = "";
    const call = async (
      name: string,
      args: Result = {},
      conversationId = CONVERSATION,
      capabilities: Result = {},
    ): Promise<Result> => {
      const replies = await runMcpSession(
        [
          { jsonrpc: "2.0", id: 1, method: "initialize", params: { capabilities } },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name,
              arguments: conversationId ? { ...args, conversation_id: conversationId } : args,
            },
          },
        ],
        { TELRA_RUNTIME_DIR: runtimeDir },
      );
      const result = replies.find((r) => r.id === 2)?.result as
        | { isError?: boolean; content?: { text: string }[]; structuredContent?: Result }
        | undefined;
      assert.ok(result?.structuredContent && !result.isError, JSON.stringify(result));
      assertConforms(TOOLS_BY_NAME, name, result.structuredContent);
      lastText = result.content?.[0]?.text ?? "";
      return result.structuredContent;
    };
    try {
      const reporter = await spawn(manager, "[POST_MAIN]", "idle");
      const asker = await spawn(manager, "[ASK_PERMISSION]", "needs_permission");
      const [permission] = manager.pollEvents(asker, 0, CONVERSATION).pending_permissions;
      assert.ok(permission);
      manager.resolvePermission(asker, permission.request_id, "allow_once", CONVERSATION);
      await waitForStatus(manager, asker, "idle");
      await manager.followUpWorker(asker, "[EMIT_USAGE:5:100]", false, CONVERSATION);
      await waitForStatus(manager, asker, "idle");
      await runBusCall(manager, asker, CONVERSATION, "spawn_worker", { prompt: "child" });

      const spawned = await call("spawn_worker", { prompt: "quick" });
      assert.equal(typeof spawned.worker_id, "string");
      const spawnedText = JSON.parse(lastText) as Result;
      const spawnedSummary = manager
        .listWorkers(CONVERSATION)
        .find((w) => w.worker_id === spawned.worker_id);
      assert.ok(spawnedSummary?.session_id);
      assert.equal(spawned.session_id, spawnedSummary.session_id);
      assert.equal(spawnedText.session_id, spawnedSummary.session_id);
      const pane = await call("spawn_worker");
      assert.equal(pane.worker_id, undefined);
      assert.equal(pane.session_id, undefined);
      await call("open_workers_pane");
      const picker = await call("open_workers_pane", {}, "", UI_CAPABILITIES);
      assert.ok(picker.available_conversations);

      const reported = await call("get_worker_result", { worker_id: reporter });
      assert.notDeepEqual(reported.main_messages, []);
      const asked = await call("get_worker_result", { worker_id: asker });
      assert.notDeepEqual(asked.tool_summary, []);
      await call("list_workers");
      await call("follow_up_worker", { worker_id: reporter, prompt: "again" });
      await waitForStatus(manager, reporter, "idle");
      await call("close_worker", { worker_id: reporter });
    } finally {
      await close();
    }
  });
});

describe("telra_bus results", () => {
  it("match their output schemas", async () => {
    const manager = createManager();
    try {
      const parent = await spawn(manager, "ready", "idle");
      let lastBusText = "";
      const call = async (name: string, args: Result = {}): Promise<Result> => {
        const rpc = await runBusCall(manager, parent, CONVERSATION, name, args);
        const result = rpc.result?.structuredContent as Result | undefined;
        assert.ok(result && !result.error, JSON.stringify(rpc));
        assertConforms(TELRA_BUS_TOOLS_BY_NAME, name, result);
        lastBusText = rpc.result?.content?.[0]?.text ?? "";
        return result;
      };

      const childSpawn = await call("spawn_worker", { prompt: "child" });
      const child = String(childSpawn.worker_id);
      const childText = JSON.parse(lastBusText) as Result;
      const childSummary = manager.listWorkers(CONVERSATION).find((w) => w.worker_id === child);
      assert.ok(childSummary?.session_id);
      assert.equal(childSpawn.session_id, childSummary.session_id);
      assert.equal(childText.session_id, childSummary.session_id);
      await waitForStatus(manager, child, "idle");
      await call("post_message", { recipient: "main", body: "hello" });
      await call("post_message", { recipient: child, body: "hello" });
      await waitForStatus(manager, child, "idle");
      await call("follow_up_worker", { worker_id: child, prompt: "more" });
      await waitForStatus(manager, child, "idle");
      await call("get_worker_result", { worker_id: child });
      await call("list_workers");
      await call("wait_for_workers", { mode: "all_idle" });
      await call("close_worker", { worker_id: child });
    } finally {
      await manager.shutdown();
    }
  });
});

describe("failed telra_bus calls", () => {
  // Clients check any structuredContent against the schema, even on an error.
  it("carry the error as text alone", async () => {
    const manager = createManager();
    try {
      const caller = await spawn(manager, "ready", "idle");
      const rpc = await runBusCall(manager, caller, CONVERSATION, "close_worker", {
        worker_id: "missing",
      });
      assert.equal(rpc.result?.isError, true);
      assert.equal(rpc.result?.structuredContent, undefined);
    } finally {
      await manager.shutdown();
    }
  });
});

describe("failed telra_workers calls", () => {
  // Clients check any structuredContent against the schema, even on an error.
  it("carry the error as text alone when the tool has an output schema", async () => {
    const { runtimeDir, close } = await startTestDaemon();
    try {
      const requests = ["get_worker_result", "close_worker", "poll_events"].map((name, i) => ({
        jsonrpc: "2.0",
        id: i + 2,
        method: "tools/call",
        params: { name, arguments: { worker_id: 1 } },
      }));
      const replies = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { capabilities: UI_CAPABILITIES },
          },
          ...requests,
        ],
        { TELRA_RUNTIME_DIR: runtimeDir },
      );
      const reply = (id: number) =>
        replies.find((r) => r.id === id)?.result as {
          isError?: boolean;
          content: { text: string }[];
          structuredContent?: Result;
        };
      for (const id of [2, 3]) {
        assert.equal(reply(id).isError, true);
        assert.equal(reply(id).structuredContent, undefined);
        assert.match(reply(id).content[0]?.text ?? "", /INVALID_INPUT/);
      }
      // poll_events declares no schema, and the sidebar reads its structured error.
      assert.ok(reply(4).structuredContent?.error);
    } finally {
      await close();
    }
  });
});
