import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { daemonHttpRequest } from "../../src/daemon/daemon-client.ts";
import type { WorkerManager } from "../../src/workers/worker-manager.ts";
import { spawnScopedPair, startTestDaemon } from "../helpers/daemon-test-utils.ts";
import {
  runMcpSession,
  UI_CAPABILITIES,
  waitForStatus,
  errorOf,
} from "../helpers/worker-test-utils.ts";

async function runSecondTurn(manager: WorkerManager, workerId: string) {
  await manager.followUpWorker(workerId, "[REPLY:second-turn]", false, "conv-ctl-a");
  await waitForStatus(manager, workerId, "idle");
}

describe("daemon conversation scoping", () => {
  it("scopes GET /result by conversation_id and selects turns with all_turns", async () => {
    const { daemon, close } = await startTestDaemon();
    try {
      const { wConvA } = await spawnScopedPair(daemon.manager);

      // An explicit empty conversation_id= is preserved and rejects a scoped worker
      const emptyResultRes = await daemonHttpRequest<{ error?: { code?: string } }>(
        daemon.info,
        "GET",
        `/result?worker_id=${encodeURIComponent(wConvA.worker_id)}&conversation_id=`,
      );
      assert.equal(emptyResultRes.status, 404);
      assert.equal(emptyResultRes.data.error?.code, "WORKER_NOT_FOUND");

      const matchingResultRes = await daemonHttpRequest<{
        worker_id?: string;
        conversation_id?: string;
        final_message?: string;
      }>(
        daemon.info,
        "GET",
        `/result?worker_id=${encodeURIComponent(wConvA.worker_id)}&conversation_id=conv-ctl-a`,
      );
      assert.equal(matchingResultRes.status, 200);
      assert.equal(matchingResultRes.data.worker_id, wConvA.worker_id);
      assert.equal(matchingResultRes.data.conversation_id, "conv-ctl-a");

      // Multi-turn GET /result defaults to latest turn, honors all_turns=true/false, rejects invalid values
      await waitForStatus(daemon.manager, wConvA.worker_id, "idle");
      await daemon.manager.followUpWorker(
        wConvA.worker_id,
        "[REPLY:second-turn]",
        false,
        "conv-ctl-a",
      );
      await waitForStatus(daemon.manager, wConvA.worker_id, "idle");
      const latestHttpRes = await daemonHttpRequest<{ final_message?: string }>(
        daemon.info,
        "GET",
        `/result?worker_id=${encodeURIComponent(wConvA.worker_id)}&conversation_id=conv-ctl-a&all_turns=false`,
      );
      assert.equal(latestHttpRes.status, 200);
      assert.equal(latestHttpRes.data.final_message, "second-turn");

      const allTurnsHttpRes = await daemonHttpRequest<{ final_message?: string }>(
        daemon.info,
        "GET",
        `/result?worker_id=${encodeURIComponent(wConvA.worker_id)}&conversation_id=conv-ctl-a&all_turns=true`,
      );
      assert.equal(allTurnsHttpRes.status, 200);
      assert.equal(allTurnsHttpRes.data.final_message, "echo:quick-a\n\nsecond-turn");

      const badAllTurnsRes = await daemonHttpRequest<{ error?: { code?: string } }>(
        daemon.info,
        "GET",
        `/result?worker_id=${encodeURIComponent(wConvA.worker_id)}&conversation_id=conv-ctl-a&all_turns=yes`,
      );
      assert.equal(badAllTurnsRes.status, 400);
      assert.equal(badAllTurnsRes.data.error?.code, "INVALID_INPUT");
    } finally {
      await close();
    }
  });

  it("MCP server prefers host _meta over caller args and forwards an empty conversation_id", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const { wConvA } = await spawnScopedPair(daemon.manager);
      await runSecondTurn(daemon.manager, wConvA.worker_id);

      const mcpResponses = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2024-11-05" },
          },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "list_workers",
              arguments: { conversation_id: "conv-ctl-b" },
              _meta: { conversationId: "conv-ctl-a" },
            },
          },
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "get_worker_result",
              arguments: { worker_id: wConvA.worker_id },
            },
          },
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "close_worker",
              arguments: { worker_id: wConvA.worker_id },
            },
          },
          {
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: {
              name: "get_worker_result",
              arguments: { worker_id: wConvA.worker_id },
              _meta: { conversationId: "conv-ctl-a" },
            },
          },
          {
            jsonrpc: "2.0",
            id: 6,
            method: "tools/call",
            params: {
              name: "get_worker_result",
              arguments: { worker_id: wConvA.worker_id, all_turns: true },
              _meta: { conversationId: "conv-ctl-a" },
            },
          },
        ],
        { TELRA_RUNTIME_DIR: runtimeDir },
      );

      const metaListRes = mcpResponses.find((r) => r.id === 2)?.result as
        | {
            structuredContent?: { conversation_id?: string; workers: Array<{ worker_id: string }> };
          }
        | undefined;
      assert.equal(metaListRes?.structuredContent?.conversation_id, "conv-ctl-a");
      assert.deepEqual(
        metaListRes?.structuredContent?.workers.map((w) => w.worker_id),
        [wConvA.worker_id],
      );

      const unscopedResult = mcpResponses.find((r) => r.id === 3)?.result as
        | { isError?: boolean; content?: { text: string }[] }
        | undefined;
      assert.equal(unscopedResult?.isError, true);
      assert.equal(errorOf(unscopedResult)?.code, "WORKER_NOT_FOUND");

      const unscopedClose = mcpResponses.find((r) => r.id === 4)?.result as
        | { isError?: boolean; content?: { text: string }[] }
        | undefined;
      assert.equal(unscopedClose?.isError, true);
      assert.equal(errorOf(unscopedClose)?.code, "WORKER_NOT_FOUND");

      const mcpLatestResult = mcpResponses.find((r) => r.id === 5)?.result as
        | { structuredContent?: { final_message?: string } }
        | undefined;
      assert.equal(mcpLatestResult?.structuredContent?.final_message, "second-turn");

      const mcpAllTurnsResult = mcpResponses.find((r) => r.id === 6)?.result as
        | { structuredContent?: { final_message?: string } }
        | undefined;
      assert.equal(
        mcpAllTurnsResult?.structuredContent?.final_message,
        "echo:quick-a\n\nsecond-turn",
      );
    } finally {
      await close();
    }
  });

  it("MCP server scopes a call by Antigravity's conversation_id, not its root", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const { wConvA, wConvB } = await spawnScopedPair(daemon.manager);
      const listWorkers = (id: number, meta: Record<string, string>) => ({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "list_workers", arguments: { conversation_id: "conv-ctl-b" }, _meta: meta },
      });

      const responses = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2024-11-05" },
          },
          listWorkers(2, {
            "antigravity.google/conversation_id": "conv-ctl-a",
            "antigravity.google/root_conversation_id": "conv-ctl-b",
          }),
          listWorkers(3, { "antigravity.google/root_conversation_id": "conv-ctl-a" }),
        ],
        { TELRA_RUNTIME_DIR: runtimeDir },
      );

      const listedIds = (id: number) => {
        const result = responses.find((r) => r.id === id)?.result as
          | { structuredContent?: { workers: Array<{ worker_id: string }> } }
          | undefined;
        return result?.structuredContent?.workers.map((w) => w.worker_id);
      };
      assert.deepEqual(listedIds(2), [wConvA.worker_id]);
      assert.deepEqual(listedIds(3), [wConvB.worker_id]);
    } finally {
      await close();
    }
  });

  it("daemon and MCP ack_main_messages validate input and scope by conversation", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const { wConvA } = await spawnScopedPair(daemon.manager);

      const badAckRes = await daemonHttpRequest<{ error?: { code?: string } }>(
        daemon.info,
        "POST",
        "/main-messages/ack",
        { conversation_id: "conv-ctl-a", message_ids: "not-an-array" },
      );
      assert.equal(badAckRes.status, 400);
      assert.equal(badAckRes.data.error?.code, "INVALID_INPUT");

      const msgConvA = await daemon.manager.handlePostMessage(wConvA.worker_id, "main", "done-a");
      const wrongConvAck = await daemonHttpRequest<{ acked_ids: string[]; remaining: number }>(
        daemon.info,
        "POST",
        "/main-messages/ack",
        { conversation_id: "conv-ctl-b", message_ids: [msgConvA.message_id] },
      );
      assert.equal(wrongConvAck.status, 200);
      assert.deepEqual(wrongConvAck.data.acked_ids, []);

      const mcpAckResponses = await runMcpSession(
        [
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
            params: {
              name: "ack_main_messages",
              arguments: { conversation_id: "conv-ctl-b", message_ids: [msgConvA.message_id] },
              _meta: { conversationId: "conv-ctl-a" },
            },
          },
        ],
        { TELRA_RUNTIME_DIR: runtimeDir },
      );
      const mcpAckRes = mcpAckResponses.find((r) => r.id === 2)?.result as
        | { structuredContent?: { acked_ids: string[]; remaining: number } }
        | undefined;
      assert.deepEqual(mcpAckRes?.structuredContent, {
        acked_ids: [msgConvA.message_id],
        remaining: 0,
      });
      assert.equal(daemon.manager.pollEvents(undefined, 0, "conv-ctl-a").main_messages.length, 0);
    } finally {
      await close();
    }
  });
});
