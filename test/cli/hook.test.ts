import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildHookOutput } from "../../src/hook.ts";

describe("PreToolUse conversation_id hook", () => {
  it("injects conversation_id for telra_workers calls and ignores other servers", () => {
    const injected = buildHookOutput({
      conversationId: "conv-123",
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "telra_workers",
          ToolName: "spawn_worker",
          Arguments: { name: "auditor", prompt: "audit repo" },
        },
      },
    });
    assert.deepEqual(injected, {
      decision: "allow",
      overwrite: {
        Arguments: {
          name: "auditor",
          prompt: "audit repo",
          conversation_id: "conv-123",
        },
      },
    });

    // No-op when already matching
    const alreadySet = buildHookOutput({
      conversationId: "conv-123",
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "telra_workers",
          ToolName: "list_workers",
          Arguments: { conversation_id: "conv-123" },
        },
      },
    });
    assert.deepEqual(alreadySet, {});

    // Ignores unrelated MCP servers
    const otherServer = buildHookOutput({
      conversationId: "conv-123",
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "other_server",
          ToolName: "spawn_worker",
          Arguments: {},
        },
      },
    });
    assert.deepEqual(otherServer, {});

    // Supports close_worker via call_mcp_tool
    const closeInjected = buildHookOutput({
      conversationId: "conv-123",
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "telra_workers",
          ToolName: "close_worker",
          Arguments: { worker_id: "w-123" },
        },
      },
    });
    assert.deepEqual(closeInjected, {
      decision: "allow",
      overwrite: {
        Arguments: {
          worker_id: "w-123",
          conversation_id: "conv-123",
        },
      },
    });

    // Supports direct MCP tool calls
    const direct = buildHookOutput({
      conversationId: "conv-456",
      toolCall: {
        name: "mcp_telra_workers_open_workers_pane",
        args: {},
      },
    });
    assert.deepEqual(direct, {
      decision: "allow",
      overwrite: {
        conversation_id: "conv-456",
      },
    });
  });
});
