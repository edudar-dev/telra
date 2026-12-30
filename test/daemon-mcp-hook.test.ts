import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { daemonHttpRequest } from "../src/daemon-client.ts";
import { ensureDaemonRunning } from "../src/daemon-launch.ts";
import { startDaemon } from "../src/daemon.ts";
import { buildHookOutput } from "../src/hook.ts";
import { readRuntimeInfo, writeRuntimeInfo } from "../src/runtime.ts";
import type { WorkerManager } from "../src/worker-manager.ts";
import {
  MOCK_ACP,
  runCtl,
  runMcpSession,
  waitForStatus,
  UI_CAPABILITIES,
} from "./helpers/worker-test-utils.ts";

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

async function startTestDaemon() {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-w-"));
  const daemon = await startDaemon({
    runtimeDir,
    acpCommand: process.execPath,
    acpArgs: [MOCK_ACP],
    sandbox: false,
    enableLoopbackMcp: true,
  });
  const close = async () => {
    await daemon.close();
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  };
  return { daemon, runtimeDir, close };
}

async function spawnScopedPair(manager: WorkerManager) {
  const wConvA = await manager.spawnWorker({
    conversation_id: "conv-ctl-a",
    name: "ctl-a",
    prompt: "quick-a",
  });
  const wConvB = await manager.spawnWorker({
    conversation_id: "conv-ctl-b",
    name: "ctl-b",
    prompt: "quick-b",
  });
  await waitForStatus(manager, wConvA.worker_id, "idle");
  await waitForStatus(manager, wConvB.worker_id, "idle");
  return { wConvA, wConvB };
}

async function runSecondTurn(manager: WorkerManager, workerId: string) {
  await manager.followUpWorker(workerId, "[REPLY:second-turn]", false, "conv-ctl-a");
  await waitForStatus(manager, workerId, "idle");
}

describe("daemon + telra-ctl wait", () => {
  it("exits on worker idle", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const w1 = await daemon.manager.spawnWorker({ name: "w1", prompt: "quick-job" });
      const waitIdleOut = await runCtl(runtimeDir, [
        "wait",
        "--any",
        "--ids",
        w1.worker_id,
        "--timeout",
        "5",
      ]);
      assert.equal(waitIdleOut.code, 0, `telra-ctl failed: ${waitIdleOut.stderr}`);
      const waitIdleJson = JSON.parse(waitIdleOut.stdout);
      assert.equal(waitIdleJson.reason, "worker_idle");
      assert.equal(waitIdleJson.worker.worker_id, w1.worker_id);
    } finally {
      await close();
    }
  });

  it("exits on post_message('main', ...) before the worker reaches idle", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const w2 = await daemon.manager.spawnWorker({ name: "w2", prompt: "[POST_MAIN]" });
      const waitMsgOut = await runCtl(runtimeDir, [
        "wait",
        "--any",
        "--ids",
        w2.worker_id,
        "--timeout",
        "5",
      ]);
      assert.equal(waitMsgOut.code, 0, `telra-ctl failed: ${waitMsgOut.stderr}`);
      const waitMsgJson = JSON.parse(waitMsgOut.stdout);
      assert.equal(waitMsgJson.reason, "main_message");
      assert.equal(waitMsgJson.message.sender, w2.worker_id);
      assert.equal(waitMsgJson.message.body, "hello from worker");
    } finally {
      await close();
    }
  });

  it("lists and waits only on workers of the caller's conversation", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const wConvA = await daemon.manager.spawnWorker({
        conversation_id: "conv-ctl-a",
        name: "ctl-a",
        prompt: "quick-a",
      });
      const wConvB = await daemon.manager.spawnWorker({
        conversation_id: "conv-ctl-b",
        name: "ctl-b",
        prompt: "quick-b",
      });
      const listA = await runCtl(runtimeDir, ["list"], {
        ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-a",
      });
      assert.equal(listA.code, 0, `telra-ctl list failed: ${listA.stderr}`);
      const listAJson = JSON.parse(listA.stdout);
      assert.deepEqual(
        listAJson.workers.map((w: { worker_id: string }) => w.worker_id),
        [wConvA.worker_id],
      );

      const waitB = await runCtl(runtimeDir, ["wait", "--any", "--timeout", "5"], {
        ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-b",
      });
      assert.equal(waitB.code, 0, `telra-ctl wait conv-b failed: ${waitB.stderr}`);
      const waitBJson = JSON.parse(waitB.stdout);
      assert.equal(waitBJson.worker.worker_id, wConvB.worker_id);
    } finally {
      await close();
    }
  });
});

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
        | { isError?: boolean; structuredContent?: { error?: { code?: string } } }
        | undefined;
      assert.equal(unscopedResult?.isError, true);
      assert.equal(unscopedResult?.structuredContent?.error?.code, "WORKER_NOT_FOUND");

      const unscopedClose = mcpResponses.find((r) => r.id === 4)?.result as
        | { isError?: boolean; structuredContent?: { error?: { code?: string } } }
        | undefined;
      assert.equal(unscopedClose?.isError, true);
      assert.equal(unscopedClose?.structuredContent?.error?.code, "WORKER_NOT_FOUND");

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

describe("closing workers over telra-ctl and MCP", () => {
  it("telra-ctl close enforces conversation scope and validates its arguments", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const { wConvA, wConvB } = await spawnScopedPair(daemon.manager);

      const noDaemonDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-no-daemon-"));
      try {
        const missingNoDaemon = await runCtl(noDaemonDir, ["close"]);
        assert.equal(missingNoDaemon.code, 2);
        assert.equal(readRuntimeInfo(noDaemonDir), null);

        const extraNoDaemon = await runCtl(noDaemonDir, [
          "close",
          wConvA.worker_id,
          wConvB.worker_id,
        ]);
        assert.equal(extraNoDaemon.code, 2);
        assert.equal(readRuntimeInfo(noDaemonDir), null);
      } finally {
        fs.rmSync(noDaemonDir, { recursive: true, force: true });
      }

      const missingIdClose = await runCtl(runtimeDir, ["close"]);
      assert.equal(missingIdClose.code, 2);

      const extraIdClose = await runCtl(runtimeDir, ["close", wConvA.worker_id, wConvB.worker_id]);
      assert.equal(extraIdClose.code, 2);

      const wrongEnvClose = await runCtl(runtimeDir, ["close", wConvA.worker_id], {
        ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-b",
      });
      assert.equal(wrongEnvClose.code, 1);
      assert.equal(JSON.parse(wrongEnvClose.stdout).error?.code, "WORKER_NOT_FOUND");

      const unscopedCtlClose = await runCtl(runtimeDir, ["close", wConvA.worker_id]);
      assert.equal(unscopedCtlClose.code, 1);
      assert.equal(JSON.parse(unscopedCtlClose.stdout).error?.code, "WORKER_NOT_FOUND");

      const explicitConvClose = await runCtl(runtimeDir, [
        "close",
        wConvA.worker_id,
        "--conversation-id",
        "conv-ctl-a",
      ]);
      assert.equal(
        explicitConvClose.code,
        0,
        `telra-ctl close failed: ${explicitConvClose.stderr}`,
      );
      assert.deepEqual(JSON.parse(explicitConvClose.stdout), {
        worker_id: wConvA.worker_id,
        status: "closed",
      });

      const envScopedClose = await runCtl(runtimeDir, ["close", wConvB.worker_id], {
        ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-b",
      });
      assert.equal(envScopedClose.code, 0, `telra-ctl close env failed: ${envScopedClose.stderr}`);
      assert.deepEqual(JSON.parse(envScopedClose.stdout), {
        worker_id: wConvB.worker_id,
        status: "closed",
      });
    } finally {
      await close();
    }
  });

  it("telra-ctl close --all closes a worker of another conversation", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const wConvC = await daemon.manager.spawnWorker({
        conversation_id: "conv-ctl-c",
        name: "ctl-c",
        prompt: "quick-c",
      });
      const allFlagClose = await runCtl(runtimeDir, ["close", wConvC.worker_id, "--all"], {
        ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-other",
      });
      assert.equal(allFlagClose.code, 0, `telra-ctl close --all failed: ${allFlagClose.stderr}`);
      assert.deepEqual(JSON.parse(allFlagClose.stdout), {
        worker_id: wConvC.worker_id,
        status: "closed",
      });

      const wConvC2 = await daemon.manager.spawnWorker({
        conversation_id: "conv-ctl-c2",
        name: "ctl-c2",
        prompt: "quick-c2",
      });
      const allFlagBeforeId = await runCtl(runtimeDir, ["close", "--all", wConvC2.worker_id]);
      assert.equal(allFlagBeforeId.code, 0);
      assert.deepEqual(JSON.parse(allFlagBeforeId.stdout), {
        worker_id: wConvC2.worker_id,
        status: "closed",
      });
    } finally {
      await close();
    }
  });

  it("MCP close_worker closes a worker of the conversation it names", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const wConvD = await daemon.manager.spawnWorker({
        conversation_id: "conv-ctl-d",
        name: "ctl-d",
        prompt: "quick-d",
      });
      const mcpCloseResponses = await runMcpSession(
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
              name: "close_worker",
              arguments: { worker_id: wConvD.worker_id, conversation_id: "conv-ctl-d" },
            },
          },
        ],
        { TELRA_RUNTIME_DIR: runtimeDir },
      );
      const mcpCloseRes = mcpCloseResponses.find((r) => r.id === 2)?.result as
        | { structuredContent?: { worker_id?: string; status?: string } }
        | undefined;
      assert.deepEqual(mcpCloseRes?.structuredContent, {
        worker_id: wConvD.worker_id,
        status: "closed",
      });
    } finally {
      await close();
    }
  });

  it("an explicit empty --conversation-id lists and closes only unscoped workers", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const { wConvA, wConvB } = await spawnScopedPair(daemon.manager);

      const wUnscoped = await daemon.manager.spawnWorker({
        name: "unscoped-close",
        prompt: "quick-unscoped",
      });
      const listEmptyConv = await runCtl(runtimeDir, ["list", "--conversation-id", ""], {
        ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-a",
      });
      assert.equal(listEmptyConv.code, 0, `telra-ctl list empty failed: ${listEmptyConv.stderr}`);
      const listEmptyJson = JSON.parse(listEmptyConv.stdout) as {
        workers: Array<{ worker_id: string }>;
      };
      assert.ok(listEmptyJson.workers.some((w) => w.worker_id === wUnscoped.worker_id));
      assert.ok(!listEmptyJson.workers.some((w) => w.worker_id === wConvA.worker_id));
      assert.ok(!listEmptyJson.workers.some((w) => w.worker_id === wConvB.worker_id));

      const explicitEmptyConvClose = await runCtl(
        runtimeDir,
        ["close", wUnscoped.worker_id, "--conversation-id", ""],
        { ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-a" },
      );
      assert.equal(
        explicitEmptyConvClose.code,
        0,
        `telra-ctl close explicit empty conv failed: ${explicitEmptyConvClose.stderr}`,
      );
      assert.deepEqual(JSON.parse(explicitEmptyConvClose.stdout), {
        worker_id: wUnscoped.worker_id,
        status: "closed",
      });
    } finally {
      await close();
    }
  });
});

describe("daemon pane focus", () => {
  it("open_workers_pane and spawn_worker bump focus_seq on unscoped polls", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const initialUnscoped = daemon.manager.pollEvents(undefined, 0, "");
      assert.equal(initialUnscoped.focus_seq, 0);
      assert.equal(initialUnscoped.focus_conversation_id, null);
      const initialScoped = daemon.manager.pollEvents(undefined, 0, "conv-ctl-a");
      assert.equal(initialScoped.focus_seq, undefined);
      assert.equal(initialScoped.focus_conversation_id, undefined);

      const focusResponses = await runMcpSession(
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
              name: "open_workers_pane",
              arguments: {},
            },
          },
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "open_workers_pane",
              arguments: { conversation_id: "conv-ctl-a" },
            },
          },
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "spawn_worker",
              arguments: { conversation_id: "conv-ctl-b", name: "focus-b", prompt: "quick-focus" },
            },
          },
        ],
        { TELRA_RUNTIME_DIR: runtimeDir },
      );
      assert.ok(focusResponses.find((r) => r.id === 2));
      assert.ok(focusResponses.find((r) => r.id === 3));
      assert.ok(focusResponses.find((r) => r.id === 4));

      const afterFocus = daemon.manager.pollEvents(undefined, 0, "");
      assert.equal(afterFocus.focus_seq, 2);
      assert.equal(afterFocus.focus_conversation_id, "conv-ctl-b");

      daemon.manager.closeConversation("conv-ctl-b");
      const afterArchive = daemon.manager.pollEvents(undefined, 0, "");
      assert.equal(afterArchive.focus_seq, 2);
      assert.equal(afterArchive.focus_conversation_id, null);
    } finally {
      await close();
    }
  });
});

describe("MCP protocol version negotiation", () => {
  for (const [requested, expected] of [
    ["2024-11-05", "2024-11-05"],
    ["2025-03-26", "2025-03-26"],
    ["2025-06-18", "2025-06-18"],
    ["2025-11-25", "2025-11-25"],
    ["1900-01-01", "2025-11-25"],
    ["2026-07-28", "2025-11-25"],
    [123, "2025-11-25"],
    [undefined, "2025-11-25"],
  ] as const) {
    it(`negotiates ${expected} for ${String(requested)}`, async () => {
      const params = requested === undefined ? {} : { protocolVersion: requested };
      const [response] = await runMcpSession([
        { jsonrpc: "2.0", id: 1, method: "initialize", params },
      ]);
      const result = response?.result as { protocolVersion?: string } | undefined;
      assert.equal(result?.protocolVersion, expected);
    });
  }
});

describe("MCP server metadata & visibility split", () => {
  it("exposes aux_pane entrypoints without global and splits app-only tools", async () => {
    const responses = await runMcpSession([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: UI_CAPABILITIES },
      },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 4, method: "resources/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "resources/read",
        params: { uri: "ui://telra/sidebar.html" },
      },
    ]);

    interface McpToolEntry {
      name: string;
      _meta?: {
        ui?: {
          resourceUri?: string;
          visibility?: string[];
        };
        "com.google.antigravity/ui"?: {
          entrypoints?: Array<{
            type?: string;
            title?: string;
            tabKey?: string;
          }>;
        };
      };
    }

    const toolsResult = responses.find((r) => r.id === 2)?.result as
      | { tools?: McpToolEntry[] }
      | undefined;
    const toolsList = toolsResult?.tools ?? [];
    const byName = new Map(toolsList.map((t) => [t.name, t]));

    for (const modelTool of [
      "spawn_worker",
      "follow_up_worker",
      "list_workers",
      "get_worker_result",
      "close_worker",
      "open_workers_pane",
    ]) {
      const tool = byName.get(modelTool);
      assert.ok(tool, `missing model tool ${modelTool}`);
      const vis = tool._meta?.ui?.visibility;
      assert.notDeepEqual(vis, ["app"]);
    }

    for (const appTool of [
      "poll_events",
      "steer_worker",
      "interrupt_worker",
      "resolve_permission",
      "set_worker_config",
      "ack_main_messages",
    ]) {
      const tool = byName.get(appTool);
      assert.ok(tool, `missing app-only tool ${appTool}`);
      assert.deepEqual(tool._meta?.ui?.visibility, ["app"]);
    }

    for (const paneTool of ["spawn_worker", "open_workers_pane"]) {
      const meta = byName.get(paneTool)?._meta;
      assert.equal(meta?.ui?.resourceUri, "ui://telra/sidebar.html");
      const entrypoints = meta?.["com.google.antigravity/ui"]?.entrypoints ?? [];
      assert.equal(entrypoints.length, 1);
      assert.equal(entrypoints[0]?.type, "aux_pane");
      assert.equal(entrypoints[0]?.title, "Telra");
      assert.equal(entrypoints[0]?.tabKey, "resourceUri");
    }

    const listResult = responses.find((r) => r.id === 4)?.result as
      | {
          resources?: Array<{
            uri?: string;
            _meta?: { ui?: { csp?: { resourceDomains?: string[] } } };
          }>;
        }
      | undefined;
    const listedSidebar = listResult?.resources?.find((r) => r.uri === "ui://telra/sidebar.html");
    assert.deepEqual(listedSidebar?._meta?.ui?.csp?.resourceDomains, [
      "https://fonts.googleapis.com",
      "https://fonts.gstatic.com",
    ]);

    const readResult = responses.find((r) => r.id === 3)?.result as
      | {
          contents?: Array<{
            mimeType?: string;
            text?: string;
            _meta?: { ui?: { csp?: { resourceDomains?: string[] } } };
          }>;
        }
      | undefined;
    const resRead = readResult?.contents?.[0];
    assert.equal(resRead?.mimeType, "text/html;profile=mcp-app");
    assert.ok(resRead?.text?.includes("poll_events"));
    assert.deepEqual(resRead?._meta?.ui?.csp?.resourceDomains, [
      "https://fonts.googleapis.com",
      "https://fonts.gstatic.com",
    ]);
  });

  it("refuses to overwrite runtime.json when an existing daemon PID is alive but unreachable", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-live-guard-"));
    try {
      const sentinel = {
        transport: "tcp" as const,
        host: "127.0.0.1",
        port: 1,
        token: "sentinel-token",
        pid: process.pid,
        startedAt: new Date().toISOString(),
        processPerSession: false,
      };
      writeRuntimeInfo(sentinel, runtimeDir);

      await assert.rejects(
        () => ensureDaemonRunning({ runtimeDir, startupTimeoutMs: 1_000 }),
        /Refusing to overwrite live daemon state/,
      );

      const after = readRuntimeInfo(runtimeDir);
      assert.deepEqual(after, sentinel);

      // telra-ctl stop-daemon must exit non-zero with error JSON when daemon socket is unreachable
      const stopRes = await runCtl(runtimeDir, ["stop-daemon"]);
      assert.notEqual(stopRes.code, 0);
      const stopErr = JSON.parse(stopRes.stderr);
      assert.equal(stopErr.ok, false);
      assert.equal(stopErr.stopped, false);
      assert.ok(typeof stopErr.error === "string" && stopErr.error.length > 0);
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("works when bin/telra-ctl is invoked through a symlink and bin/telra-hook runs directly", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "telra-launcher-"));
    try {
      const hookBin = path.resolve("bin", "telra-hook");
      const hookPayload = JSON.stringify({
        conversationId: "conv-bin-hook",
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "telra_workers",
            ToolName: "list_workers",
            Arguments: {},
          },
        },
      });
      const hookOut =
        process.platform === "win32"
          ? execFileSync(process.execPath, [hookBin], { input: hookPayload, encoding: "utf8" })
          : execFileSync(hookBin, [], { input: hookPayload, encoding: "utf8" });
      assert.deepEqual(JSON.parse(hookOut), {
        decision: "allow",
        overwrite: { Arguments: { conversation_id: "conv-bin-hook" } },
      });

      const ctlBin = path.resolve("bin", "telra-ctl");
      if (process.platform === "win32") {
        const ctlCmd = path.resolve("bin", "telra-ctl.cmd");
        const runEnv = { ...process.env, TELRA_RUNTIME_DIR: path.join(tmp, "run") };
        const result = spawnSync(
          process.env.ComSpec ?? "cmd.exe",
          ["/d", "/s", "/c", `"${ctlCmd}" status`],
          {
            env: runEnv,
            encoding: "utf8",
            windowsVerbatimArguments: true,
          },
        );
        try {
          assert.equal(result.status, 0, result.stderr || result.error?.message);
          assert.equal((JSON.parse(result.stdout) as { ok?: boolean }).ok, true);
        } finally {
          execFileSync(process.execPath, [ctlBin, "stop-daemon"], {
            env: runEnv,
            encoding: "utf8",
          });
        }
      } else {
        const link = path.join(tmp, "telra-ctl");
        fs.symlinkSync(ctlBin, link);
        const runtimeDir = path.join(tmp, "run");
        try {
          const out = execFileSync(link, ["status"], {
            env: { ...process.env, TELRA_RUNTIME_DIR: runtimeDir },
            encoding: "utf8",
          });
          assert.equal((JSON.parse(out) as { ok?: boolean }).ok, true);
        } finally {
          execFileSync(link, ["stop-daemon"], {
            env: { ...process.env, TELRA_RUNTIME_DIR: runtimeDir },
            encoding: "utf8",
          });
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
    }
  });
});
