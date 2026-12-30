import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TELRA_BUS_TOOLS_BY_NAME, TELRA_BUS_TOOLS } from "../../src/bus/bus-tools.ts";
import type { ToolDefinition } from "../../src/mcp/mcp-schema.ts";
import type { WorkerManager } from "../../src/workers/worker-manager.ts";
import { schemaViolations } from "../helpers/output-schema.ts";
import { createManager, runBusCall, waitForStatus } from "../helpers/worker-test-utils.ts";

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
  it("cover every worker-visible tool", () => {
    const declaring = (tools: readonly ToolDefinition[]) =>
      tools.filter((tool) => tool.outputSchema).map((tool) => tool.name);
    assert.deepEqual(
      declaring(TELRA_BUS_TOOLS),
      TELRA_BUS_TOOLS.map((tool) => tool.name),
    );
  });
});

describe("schema violations", () => {
  it("are found for every way a shape can change", () => {
    const schema = TELRA_BUS_TOOLS_BY_NAME.get("close_worker")?.outputSchema;
    assert.ok(schema);
    assert.deepEqual(schemaViolations(schema, { worker_id: 1, status: "gone", extra: true }), [
      "$.worker_id: expected string, got integer",
      '$.status: "gone" is not one of starting, running, steering, needs_permission, idle, error, closed',
      "$.extra: undeclared",
    ]);
    assert.deepEqual(schemaViolations(schema, { worker_id: "w" }), ["$.status: missing"]);
  });
});

describe("telra_bus results", () => {
  it("match their output schemas", async () => {
    const manager = createManager();
    try {
      const parent = await spawn(manager, "ready", "idle");
      const call = async (name: string, args: Result = {}): Promise<Result> => {
        const rpc = await runBusCall(manager, parent, CONVERSATION, name, args);
        const result = rpc.result?.structuredContent as Result | undefined;
        assert.ok(result && !result.error, JSON.stringify(rpc));
        assertConforms(TELRA_BUS_TOOLS_BY_NAME, name, result);
        return result;
      };

      const child = String((await call("spawn_worker", { prompt: "child" })).worker_id);
      await waitForStatus(manager, child, "idle");
      await call("post_message", { recipient: "main", body: "hello" });
      await call("post_message", { recipient: child, body: "hello" });
      await waitForStatus(manager, child, "idle");
      await call("follow_up_worker", { worker_id: child, prompt: "more" });
      await waitForStatus(manager, child, "idle");
      await call("get_worker_result", { worker_id: child });
      await call("list_workers");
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
