import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { busToolOfPermission, newBusServerName } from "../../src/bus/bus-permission.ts";
import { TELRA_BUS_TOOLS } from "../../src/bus/bus-tools.ts";
import { createManager, waitForStatus } from "../helpers/worker-test-utils.ts";

const SERVER = "telra_bus_0123456789abcdef";

it("correlates a Codex approval only with a live tool call in the same session", async (t) => {
  process.env.TELRA_HOST = "codex";
  t.after(() => {
    delete process.env.TELRA_HOST;
  });
  const script = `
    const lines = require("node:readline").createInterface({input: process.stdin});
    const send = (msg) => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
    let turn;
    lines.on("line", line => {
      const {id, method, params, result} = JSON.parse(line);
      if (result) {
        send({id:turn, result:{stopReason:"end_turn"}});
      } else if (method === "session/new") {
        send({id, result:{sessionId:"s", server:params.mcpServers[0].name}});
        global.server = params.mcpServers[0].name;
      } else if (method === "session/prompt") {
        turn = id;
        const variant = params.prompt[0].text;
        const toolCall = {toolCallId:"call", kind:"execute"};
        const update = {...toolCall, sessionUpdate:"tool_call", status:"in_progress",
          _meta:{is_mcp_tool_call:true}, rawInput:{server:global.server, tool:"post_message", arguments:{}}};
        const sessionId = variant === "other session" ? "other" : "s";
        send({method:"session/update", params:{sessionId, update}});
        if (variant === "completed") {
          send({method:"session/update", params:{sessionId, update:{...toolCall, sessionUpdate:"tool_call_update", status:"completed"}}});
        }
        send({id:"approval", method:"session/request_permission", params:{
          sessionId:"s", toolCall:{...toolCall, status:"pending"},
          _meta:{is_mcp_tool_approval:variant !== "unmarked"},
          options:[{optionId:"allow_once", kind:"allow_once", name:"Allow"}]
        }});
      } else send({id, result:{}});
    });
  `;
  const manager = createManager({ acpArgs: ["-e", script] });
  t.after(() => manager.shutdown());
  const { worker_id: id } = await manager.spawnWorker({ prompt: "bus" });
  await waitForStatus(manager, id, "idle");
  assert.equal(
    manager.pollEvents(id).events.find((e) => e.status === "auto_approved")?.title,
    "telra_bus/post_message",
  );
  for (const variant of ["other session", "completed", "unmarked"]) {
    await manager.followUpWorker(id, variant);
    await waitForStatus(manager, id, "needs_permission");
    await manager.resolvePermission(id, "approval", "deny");
    await waitForStatus(manager, id, "idle");
  }
});

/** The `toolCall` agy acp 1.6.5 sends for an MCP tool call. */
function mcpToolCall(serverName: string, toolName: string): Record<string, unknown> {
  const rawInput = { Arguments: {}, ServerName: serverName, ToolName: toolName };
  return {
    toolCallId: "call_1",
    name: "call_mcp_tool",
    args: rawInput,
    kind: "execute",
    title: `MCP Tool ${toolName}`,
    rawInput,
  };
}

/** The same for a shell command. */
function shellToolCall(commandLine: string): Record<string, unknown> {
  const rawInput = { CommandLine: commandLine, ServerName: SERVER, ToolName: "list_workers" };
  return {
    toolCallId: "call_2",
    name: "run_command",
    args: rawInput,
    kind: "execute",
    title: commandLine,
    rawInput,
  };
}

describe("matching a permission request to a telra_bus call", () => {
  it("matches every bus tool on the worker's own server", () => {
    for (const tool of TELRA_BUS_TOOLS) {
      const params = { toolCall: mcpToolCall(SERVER, tool.name) };
      assert.equal(busToolOfPermission(params, SERVER), tool.name);
    }
  });

  const others: Array<[string, unknown]> = [
    ["another MCP server", mcpToolCall("other_server", "list_workers")],
    ["a server holding the plain name", mcpToolCall("telra_bus", "list_workers")],
    ["another worker's server", mcpToolCall("telra_bus_fedcba9876543210", "list_workers")],
    ["a name that only starts alike", mcpToolCall(`${SERVER}_x`, "list_workers")],
    ["a tool the bus does not offer", mcpToolCall(SERVER, "delete_everything")],
    ["a shell command naming the bus", shellToolCall(`echo ${SERVER}/list_workers`)],
    [
      "a title naming the bus without the server",
      { name: "call_mcp_tool", title: `${SERVER}/list_workers` },
    ],
    ["no tool call", undefined],
    ["a tool call without input", { name: "call_mcp_tool", rawInput: null }],
  ];
  for (const [label, toolCall] of others) {
    it(`does not match ${label}`, () => {
      assert.equal(busToolOfPermission({ toolCall }, SERVER), undefined);
    });
  }

  it("names each server differently", () => {
    const name = newBusServerName();
    assert.match(name, /^telra_bus_[0-9a-f]{16}$/);
    assert.notEqual(name, newBusServerName());
  });
});

describe("permission requests for telra_bus calls", () => {
  /** Has a new worker ask permission for `toolCall`; `$BUS` stands for its server. */
  async function ask(toolCall: Record<string, unknown>, status: "idle" | "needs_permission") {
    const manager = createManager();
    const worker = await manager.spawnWorker({ prompt: "Hello", mode: "default" });
    await waitForStatus(manager, worker.worker_id, "idle");
    await manager.followUpWorker(worker.worker_id, `[ASK_TOOL:${JSON.stringify(toolCall)}]`);
    await waitForStatus(manager, worker.worker_id, status);
    return { manager, workerId: worker.worker_id };
  }

  it("approves a bus call once, without asking, and records it", async () => {
    const { manager, workerId } = await ask(mcpToolCall("$BUS", "list_workers"), "idle");
    try {
      const result = manager.getWorkerResult(workerId);
      assert.match(result.final_message, /"optionId":"allow"/);
      const { events, pending_permissions } = manager.pollEvents(workerId);
      assert.deepEqual(pending_permissions, []);
      assert.equal(events.filter((ev) => ev.type === "permission_request").length, 0);
      const audit = events.find((ev) => ev.type === "permission_resolved");
      assert.equal(audit?.status, "auto_approved");
      assert.equal(audit?.decision, "allow");
      assert.equal(audit?.title, "telra_bus/list_workers");
      assert.equal(audit?.tool_call_id, "call_1");
    } finally {
      await manager.shutdown();
    }
  });

  it("asks the user about a call to another server", async () => {
    const { manager, workerId } = await ask(
      mcpToolCall("telra_bus", "list_workers"),
      "needs_permission",
    );
    try {
      assert.equal(manager.pollEvents(workerId).pending_permissions.length, 1);
    } finally {
      await manager.shutdown();
    }
  });
});
