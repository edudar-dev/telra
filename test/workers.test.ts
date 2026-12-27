import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { startDaemon } from "../src/daemon.ts";
import { buildHookOutput } from "../src/hook.ts";
import {
  daemonHttpRequest,
  ensureDaemonRunning,
  readRuntimeInfo,
  writeRuntimeInfo,
} from "../src/runtime.ts";
import { WorkerError } from "../src/types.ts";
import { extractMentionTokens, WorkerManager } from "../src/worker-manager.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_ACP = path.join(__dirname, "mock-acp-server.ts");
const WORKER_CTL = path.resolve(__dirname, "..", "bin", "worker-ctl");
const MCP_BIN = path.resolve(__dirname, "..", "bin", "tether-mcp");

function createManager(overrides: Partial<ConstructorParameters<typeof WorkerManager>[0]> = {}) {
  return new WorkerManager({
    acpCommand: process.execPath,
    acpArgs: [MOCK_ACP],
    sandbox: false,
    enableLoopbackMcp: true,
    cancelSettleTimeoutMs: 2_000,
    ...overrides,
  });
}

function waitForStatus(
  manager: WorkerManager,
  workerId: string,
  target: string,
  timeoutMs = 3_000,
): Promise<void> {
  const existing = manager.listWorkers().find((w) => w.worker_id === workerId);
  if (existing?.status === target) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      manager.off("worker_status", onStatus);
      reject(new Error(`Timed out waiting for worker ${workerId} -> ${target}`));
    }, timeoutMs);
    const onStatus = (id: string, status: string) => {
      if (id === workerId && status === target) {
        clearTimeout(timer);
        manager.off("worker_status", onStatus);
        resolve();
      }
    };
    manager.on("worker_status", onStatus);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("tether state machine", () => {
  it("applies config strictly in model -> thought_level -> mode order and warns on unsupported effort", async () => {
    const manager = createManager();
    try {
      const spawned = await manager.spawnWorker({
        name: "cfg-test",
        prompt: "[REPORT_CONFIG_ORDER]",
        model: "gemini-2.5-pro",
        thought_level: "high",
        mode: "accept-edits",
      });
      await waitForStatus(manager, spawned.worker_id, "idle");
      const result = manager.getWorkerResult(spawned.worker_id);
      assert.equal(
        result.final_message,
        "ORDER:model=gemini-2.5-pro,thought_level=high,mode=accept-edits",
      );
      assert.equal(spawned.warnings.length, 0);

      // Unsupported thought_level should warn without crashing
      const updated = await manager.setWorkerConfig(spawned.worker_id, {
        mode: "plan",
        thought_level: "unsupported-effort",
        model: "claude-sonnet",
      });
      assert.equal(updated.warnings.length, 1);
      assert.match(updated.warnings[0] ?? "", /Unsupported thought_level/);
      assert.equal(updated.worker.model, "claude-sonnet");
      assert.equal(updated.worker.mode, "plan");
    } finally {
      await manager.shutdown();
    }
  });

  it("keeps inFlightPrompts > 0 when P1 resolves early on concurrent P2 steer and flips user_steer pending -> applied", async () => {
    const manager = createManager();
    try {
      const spawned = await manager.spawnWorker({
        name: "steer-test",
        prompt: "[SLOW_STEER_P1]",
      });
      await delay(60);

      const steerAck = await manager.steerWorker(spawned.worker_id, "[STEER_P2]");
      assert.equal(steerAck.in_flight_prompts, 2);
      assert.equal(steerAck.status, "steering");

      // Immediately after steer ACK, marker must be pending
      const pollImmediate = manager.pollEvents(spawned.worker_id, 0);
      const steerEv = pollImmediate.events.find((e) => e.seq === steerAck.seq);
      assert.ok(steerEv);
      assert.equal(steerEv.type, "user_steer");
      assert.equal(steerEv.status, "pending");

      // Wait ~90ms: P1 already resolved early with end_turn, trailing P1 chunk arrived,
      // worker MUST NOT be idle yet because P2 is still running!
      await delay(90);
      const mid = manager.listWorkers().find((w) => w.worker_id === spawned.worker_id);
      assert.ok(mid, "expected spawned worker in listWorkers");
      assert.equal(mid.in_flight_prompts, 1);
      assert.equal(mid.status, "running");

      // And trailing chunk should have flipped the steer marker to applied
      const pollMid = manager.pollEvents(spawned.worker_id, 0);
      const steerEvMid = pollMid.events.find((e) => e.seq === steerAck.seq);
      assert.equal(steerEvMid?.status, "applied");
      assert.ok(
        pollMid.events.some(
          (e) => e.type === "user_steer_applied" && e.target_seq === steerAck.seq,
        ),
      );

      // Now wait for P2 to finish
      await waitForStatus(manager, spawned.worker_id, "idle");
      const finalRes = manager.getWorkerResult(spawned.worker_id);
      assert.match(finalRes.final_message, /P2-applied-done/);
    } finally {
      await manager.shutdown();
    }
  });

  it("guards against -32603 with PERMISSION_PENDING and supports denyPendingAndSteer", async () => {
    const manager = createManager();
    try {
      const spawned = await manager.spawnWorker({
        name: "perm-test",
        prompt: "[ASK_PERMISSION]",
      });
      await waitForStatus(manager, spawned.worker_id, "needs_permission");

      // Plain steer must reject with PERMISSION_PENDING
      await assert.rejects(
        () => manager.steerWorker(spawned.worker_id, "redirect"),
        (err: unknown) => {
          assert.ok(err instanceof WorkerError);
          assert.equal(err.code, "PERMISSION_PENDING");
          return true;
        },
      );

      // denyPendingAndSteer resolves open permission as denied and dispatches P2 without -32603
      const ack = await manager.steerWorker(spawned.worker_id, "redirect-now", {
        denyPendingAndSteer: true,
      });
      assert.equal(ack.denied_permission_ids.length, 1);

      await waitForStatus(manager, spawned.worker_id, "idle");
      const res = manager.getWorkerResult(spawned.worker_id);
      assert.equal(res.error, undefined);
      assert.match(res.final_message, /echo:redirect-now/);
    } finally {
      await manager.shutdown();
    }
  });

  it("interrupt_worker sends session/cancel, awaits settlement, then dispatches replacement prompt", async () => {
    const manager = createManager();
    try {
      const spawned = await manager.spawnWorker({
        name: "int-test",
        prompt: "[SLOW_TASK]",
      });
      await delay(80);

      const intAck = await manager.interruptWorker(spawned.worker_id, "replacement-task");
      assert.equal(intAck.cancelled, true);

      await waitForStatus(manager, spawned.worker_id, "idle");
      const res = manager.getWorkerResult(spawned.worker_id);
      assert.match(res.final_message, /\[cancelled\]/);
      assert.match(res.final_message, /echo:replacement-task/);
    } finally {
      await manager.shutdown();
    }
  });

  it("isolates workers, active selection, events, results, and messaging per conversation", async () => {
    const manager = createManager();
    try {
      const wA1 = await manager.spawnWorker({
        conversation_id: "conv-a",
        name: "alpha-1",
        prompt: "task-a1",
      });
      const wA2 = await manager.spawnWorker({
        conversation_id: "conv-a",
        name: "alpha-2",
        prompt: "task-a2",
      });
      const wB1 = await manager.spawnWorker({
        conversation_id: "conv-b",
        name: "beta-1",
        prompt: "task-b1",
      });

      await Promise.all([
        waitForStatus(manager, wA1.worker_id, "idle"),
        waitForStatus(manager, wA2.worker_id, "idle"),
        waitForStatus(manager, wB1.worker_id, "idle"),
      ]);

      // Strict per-conversation listing
      const listA = manager.listWorkers("conv-a");
      const listB = manager.listWorkers("conv-b");
      const listC = manager.listWorkers("conv-c");
      const listUnscopedStrict = manager.listWorkers("", { strict: true });

      assert.deepEqual(listA.map((w) => w.worker_id).sort(), [wA1.worker_id, wA2.worker_id].sort());
      assert.deepEqual(
        listB.map((w) => w.worker_id),
        [wB1.worker_id],
      );
      assert.deepEqual(listC, []);
      assert.deepEqual(listUnscopedStrict, []);

      // Independent active worker tracking + no cross-conversation leak via pollEvents
      const pollA = manager.pollEvents(wA1.worker_id, 0, "conv-a");
      assert.equal(pollA.conversation_id, "conv-a");
      assert.equal(pollA.active_worker_id, wA1.worker_id);
      assert.equal(pollA.workers.length, 2);

      // Polling conv-b while passing a conv-a worker_id and non-zero sinceSeq must NOT expose
      // conv-a's worker and must return conv-b's fallback worker events from seq 0
      const pollB = manager.pollEvents(wA1.worker_id, 999, "conv-b");
      assert.equal(pollB.conversation_id, "conv-b");
      assert.equal(pollB.active_worker_id, wB1.worker_id);
      assert.equal(pollB.workers.length, 1);
      assert.ok(pollB.events.length > 0);

      // Polling conv-c (new conversation with no workers) returns empty
      const pollC = manager.pollEvents(undefined, 0, "conv-c");
      assert.equal(pollC.conversation_id, "conv-c");
      assert.equal(pollC.active_worker_id, null);
      assert.deepEqual(pollC.workers, []);
      assert.deepEqual(pollC.events, []);

      // Polling unscoped ("") does not leak conv-a or conv-b workers
      const pollUnscoped = manager.pollEvents(undefined, 0, "");
      assert.equal(pollUnscoped.active_worker_id, null);
      assert.deepEqual(pollUnscoped.workers, []);

      // Cross-conversation access guards (both mismatched ID and empty unscoped "")
      assert.throws(
        () => manager.getWorkerResult(wA1.worker_id, undefined, "conv-b"),
        (err: unknown) => err instanceof WorkerError && err.code === "WORKER_NOT_FOUND",
      );
      assert.throws(
        () => manager.getWorkerResult(wA1.worker_id, undefined, ""),
        (err: unknown) => err instanceof WorkerError && err.code === "WORKER_NOT_FOUND",
      );
      await assert.rejects(
        () => manager.followUpWorker(wA1.worker_id, "hijack", false, "conv-b"),
        (err: unknown) => err instanceof WorkerError && err.code === "WORKER_NOT_FOUND",
      );
      await assert.rejects(
        () => manager.followUpWorker(wA1.worker_id, "hijack-unscoped", false, ""),
        (err: unknown) => err instanceof WorkerError && err.code === "WORKER_NOT_FOUND",
      );
      await assert.rejects(
        () => manager.closeWorker(wA1.worker_id, "conv-b"),
        (err: unknown) => err instanceof WorkerError && err.code === "WORKER_NOT_FOUND",
      );
      await assert.rejects(
        () => manager.closeWorker(wA1.worker_id, ""),
        (err: unknown) => err instanceof WorkerError && err.code === "WORKER_NOT_FOUND",
      );

      // Peer messaging across conversations is blocked; main inbox is scoped
      const crossPeer = await manager.handlePostMessage(wA1.worker_id, wB1.worker_id, "cross");
      assert.equal(crossPeer.ok, false);
      assert.equal(crossPeer.delivered, "recipient_not_found");

      const mainMsg = await manager.handlePostMessage(wA1.worker_id, "main", "only-for-a");
      assert.equal(mainMsg.ok, true);
      assert.equal(manager.pollEvents(undefined, 0, "conv-a").main_messages.length, 1);
      assert.equal(manager.pollEvents(undefined, 0, "conv-b").main_messages.length, 0);
    } finally {
      await manager.shutdown();
    }
  });

  it("surfaces available_conversations on unscoped polls while keeping scoped polls isolated and excluding closed workers", async () => {
    const manager = createManager();
    try {
      const wA1 = await manager.spawnWorker({
        conversation_id: "conv-alpha",
        name: "auditor",
        prompt: "task-a1",
      });
      const wA2 = await manager.spawnWorker({
        conversation_id: "conv-alpha",
        name: "tester",
        prompt: "task-a2",
      });
      const wB1 = await manager.spawnWorker({
        conversation_id: "conv-beta",
        name: "perm-worker",
        prompt: "[ASK_PERMISSION]",
      });

      await Promise.all([
        waitForStatus(manager, wA1.worker_id, "idle"),
        waitForStatus(manager, wA2.worker_id, "idle"),
        waitForStatus(manager, wB1.worker_id, "needs_permission"),
      ]);

      // Unscoped poll keeps workers/events empty but includes available_conversations
      const unscoped = manager.pollEvents(undefined, 0, "");
      assert.equal(unscoped.conversation_id, null);
      assert.deepEqual(unscoped.workers, []);
      assert.equal(unscoped.active_worker_id, null);
      assert.ok(Array.isArray(unscoped.available_conversations));
      assert.equal(unscoped.available_conversations.length, 2);

      const byConv = new Map(unscoped.available_conversations.map((c) => [c.conversation_id, c]));
      const alpha = byConv.get("conv-alpha");
      const beta = byConv.get("conv-beta");
      assert.ok(alpha);
      assert.equal(alpha.worker_count, 2);
      assert.equal(alpha.active_count, 0);
      assert.equal(alpha.pending_permissions, 0);
      assert.deepEqual([...alpha.worker_names].sort(), ["auditor", "tester"]);

      assert.ok(beta);
      assert.equal(beta.worker_count, 1);
      assert.equal(beta.active_count, 1);
      assert.equal(beta.pending_permissions, 1);
      assert.deepEqual(beta.worker_names, ["perm-worker"]);

      // Scoped polls (both populated and empty) never expose available_conversations
      assert.equal(
        manager.pollEvents(undefined, 0, "conv-alpha").available_conversations,
        undefined,
      );
      assert.equal(
        manager.pollEvents(undefined, 0, "conv-empty").available_conversations,
        undefined,
      );

      // Closing all workers in conv-beta removes it from available_conversations
      await manager.closeWorker(wB1.worker_id, "conv-beta");
      await delay(20);
      const afterClose = manager.pollEvents(undefined, 0, "");
      assert.equal(afterClose.available_conversations?.length, 1);
      assert.equal(afterClose.available_conversations?.[0]?.conversation_id, "conv-alpha");
    } finally {
      await manager.shutdown();
    }
  });
});

describe("PreToolUse conversation_id hook", () => {
  it("injects conversation_id for tether_workers calls and ignores other servers", () => {
    const injected = buildHookOutput({
      conversationId: "conv-123",
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "tether_workers",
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
          ServerName: "tether_workers",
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

    // Supports direct MCP tool calls
    const direct = buildHookOutput({
      conversationId: "conv-456",
      toolCall: {
        name: "mcp_tether_workers_open_workers_pane",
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

describe("daemon + worker-ctl wait", () => {
  it("exits on worker idle and on post_message('main', ...)", async () => {
    const runtimeDir = fs.mkdtempSync("/tmp/agy-w-");
    const daemon = await startDaemon({
      runtimeDir,
      transport: "unix",
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      enableLoopbackMcp: true,
    });

    try {
      // 1) Exit on idle
      const w1 = await daemon.manager.spawnWorker({ name: "w1", prompt: "quick-job" });
      const waitIdleOut = await runCtl(runtimeDir, [
        "wait",
        "--any",
        "--ids",
        w1.worker_id,
        "--timeout",
        "5",
      ]);
      assert.equal(waitIdleOut.code, 0, `worker-ctl failed: ${waitIdleOut.stderr}`);
      const waitIdleJson = JSON.parse(waitIdleOut.stdout);
      assert.equal(waitIdleJson.reason, "worker_idle");
      assert.equal(waitIdleJson.worker.worker_id, w1.worker_id);

      // 2) Exit on post_message("main", ...) BEFORE worker reaches idle
      const w2 = await daemon.manager.spawnWorker({ name: "w2", prompt: "[POST_MAIN]" });
      const waitMsgOut = await runCtl(runtimeDir, [
        "wait",
        "--any",
        "--ids",
        w2.worker_id,
        "--timeout",
        "5",
      ]);
      assert.equal(waitMsgOut.code, 0, `worker-ctl failed: ${waitMsgOut.stderr}`);
      const waitMsgJson = JSON.parse(waitMsgOut.stdout);
      assert.equal(waitMsgJson.reason, "main_message");
      assert.equal(waitMsgJson.message.sender, w2.worker_id);
      assert.equal(waitMsgJson.message.body, "hello from worker");

      // 3) Conversation-scoped worker-ctl list only sees workers from that conversation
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
      assert.equal(listA.code, 0, `worker-ctl list failed: ${listA.stderr}`);
      const listAJson = JSON.parse(listA.stdout);
      assert.deepEqual(
        listAJson.workers.map((w: { worker_id: string }) => w.worker_id),
        [wConvA.worker_id],
      );

      const waitB = await runCtl(runtimeDir, ["wait", "--any", "--timeout", "5"], {
        ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-b",
      });
      assert.equal(waitB.code, 0, `worker-ctl wait conv-b failed: ${waitB.stderr}`);
      const waitBJson = JSON.parse(waitB.stdout);
      assert.equal(waitBJson.worker.worker_id, wConvB.worker_id);

      // 4) Daemon HTTP GET /result preserves explicit empty conversation_id= and rejects scoped worker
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
      }>(
        daemon.info,
        "GET",
        `/result?worker_id=${encodeURIComponent(wConvA.worker_id)}&conversation_id=conv-ctl-a`,
      );
      assert.equal(matchingResultRes.status, 200);
      assert.equal(matchingResultRes.data.worker_id, wConvA.worker_id);
      assert.equal(matchingResultRes.data.conversation_id, "conv-ctl-a");

      // 5) MCP server prioritizes host _meta over caller args and forwards empty conversation_id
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
        ],
        { TETHER_RUNTIME_DIR: runtimeDir },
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
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

describe("MCP server metadata & visibility split", () => {
  it("exposes aux_pane entrypoints without global and splits app-only tools", async () => {
    const responses = await runMcpSession([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "resources/read",
        params: { uri: "ui://tether/sidebar.html" },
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
      "close_worker",
    ]) {
      const tool = byName.get(appTool);
      assert.ok(tool, `missing app-only tool ${appTool}`);
      assert.deepEqual(tool._meta?.ui?.visibility, ["app"]);
    }

    for (const paneTool of ["spawn_worker", "open_workers_pane"]) {
      const meta = byName.get(paneTool)?._meta;
      assert.equal(meta?.ui?.resourceUri, "ui://tether/sidebar.html");
      const entrypoints = meta?.["com.google.antigravity/ui"]?.entrypoints ?? [];
      assert.equal(entrypoints.length, 1);
      assert.equal(entrypoints[0]?.type, "aux_pane");
      assert.equal(entrypoints[0]?.title, "Workers");
      assert.equal(entrypoints[0]?.tabKey, "resourceUri");
    }

    const readResult = responses.find((r) => r.id === 3)?.result as
      | { contents?: Array<{ mimeType?: string; text?: string }> }
      | undefined;
    const resRead = readResult?.contents?.[0];
    assert.equal(resRead?.mimeType, "text/html;profile=mcp-app");
    assert.ok(resRead?.text?.includes("poll_events"));
  });

  it("refuses to overwrite runtime.json when an existing daemon PID is alive but unreachable", async () => {
    const runtimeDir = fs.mkdtempSync("/tmp/tether-live-guard-");
    try {
      const sentinel = {
        transport: "unix" as const,
        socketPath: path.join(runtimeDir, "missing.sock"),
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

      // worker-ctl stop-daemon must exit non-zero with error JSON when daemon socket is unreachable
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
});

describe("tether_bus name resolution and @mention auto-handoff", () => {
  it("extracts mention tokens while ignoring code blocks, inline code, emails, and scoped packages", () => {
    const text = [
      "Hey @reviewer please check (@tester) and >@main.",
      "Duplicate @Reviewer should be deduped.",
      "Email foo@bar.com and package @scope/pkg must be ignored.",
      "Inline `@inline_ignored` must be ignored.",
      "```ts",
      "// @fenced_ignored",
      "const x = '@also_ignored';",
      "```",
    ].join("\n");

    assert.deepEqual(extractMentionTokens(text), ["reviewer", "tester", "main"]);
  });

  it("resolves post_message recipients by id, exact name, case-insensitive name, and @name with ambiguous/closed guards", async () => {
    const manager = createManager();
    try {
      const impl = await manager.spawnWorker({
        conversation_id: "conv-bus",
        name: "implementer",
        prompt: "ready",
      });
      const rev = await manager.spawnWorker({
        conversation_id: "conv-bus",
        name: "Reviewer",
        prompt: "ready",
      });
      const helperA = await manager.spawnWorker({
        conversation_id: "conv-bus",
        name: "helper",
        prompt: "ready",
      });
      const helperB = await manager.spawnWorker({
        conversation_id: "conv-bus",
        name: "helper",
        prompt: "ready",
      });
      const closedWorker = await manager.spawnWorker({
        conversation_id: "conv-bus",
        name: "archived",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(manager, impl.worker_id, "idle"),
        waitForStatus(manager, rev.worker_id, "idle"),
        waitForStatus(manager, helperA.worker_id, "idle"),
        waitForStatus(manager, helperB.worker_id, "idle"),
        waitForStatus(manager, closedWorker.worker_id, "idle"),
      ]);

      await manager.closeWorker(closedWorker.worker_id, "conv-bus");

      // Exact name
      const byExact = await manager.handlePostMessage(impl.worker_id, "Reviewer", "msg-exact");
      assert.equal(byExact.ok, true);
      assert.equal(byExact.delivered, "immediate");
      assert.equal(byExact.resolved_worker_id, rev.worker_id);
      assert.equal(byExact.resolved_name, "Reviewer");
      await waitForStatus(manager, rev.worker_id, "idle");

      // Case-insensitive + leading @
      const byAtCi = await manager.handlePostMessage(impl.worker_id, "@reviewer", "msg-at-ci");
      assert.equal(byAtCi.ok, true);
      assert.equal(byAtCi.delivered, "immediate");
      assert.equal(byAtCi.resolved_worker_id, rev.worker_id);
      await waitForStatus(manager, rev.worker_id, "idle");

      // Queued while busy
      await manager.followUpWorker(rev.worker_id, "[SLOW_TASK]", false, "conv-bus");
      await delay(50);
      const queued = await manager.handlePostMessage(impl.worker_id, "reviewer", "msg-queued");
      assert.equal(queued.ok, true);
      assert.equal(queued.delivered, "queued");
      assert.equal(queued.resolved_worker_id, rev.worker_id);

      // Ambiguous duplicate names
      const ambig = await manager.handlePostMessage(impl.worker_id, "helper", "which-one");
      assert.equal(ambig.ok, false);
      assert.equal(ambig.delivered, "ambiguous_recipient");
      assert.equal(ambig.candidates?.length, 2);
      assert.deepEqual(
        ambig.candidates?.map((c) => c.worker_id).sort(),
        [helperA.worker_id, helperB.worker_id].sort(),
      );

      // Closed target by name and by id
      const closedByName = await manager.handlePostMessage(impl.worker_id, "archived", "hi");
      assert.equal(closedByName.ok, false);
      assert.equal(closedByName.delivered, "recipient_closed");

      const closedById = await manager.handlePostMessage(
        impl.worker_id,
        closedWorker.worker_id,
        "hi",
      );
      assert.equal(closedById.ok, false);
      assert.equal(closedById.delivered, "recipient_closed");

      // Main inbox
      const toMain = await manager.handlePostMessage(impl.worker_id, "@main", "status");
      assert.equal(toMain.ok, true);
      assert.equal(toMain.delivered, "main_inbox");
      assert.equal(toMain.resolved_worker_id, "main");
      assert.equal(toMain.resolved_name, "main");

      // Prompt delivered to reviewer includes friendly sender name and worker id
      const revResult = manager.getWorkerResult(rev.worker_id, undefined, "conv-bus");
      assert.match(revResult.final_message, new RegExp(`implementer \\(${impl.worker_id}\\)`));
    } finally {
      await manager.shutdown();
    }
  });

  it("auto-hands off @mentions bidirectionally, deduplicates same-turn post_message, ignores cancelled turns, and enforces hop limit", async () => {
    const manager = createManager({ maxAutoMentionHops: 2 });
    try {
      const impl = await manager.spawnWorker({
        conversation_id: "conv-handoff",
        name: "implementer",
        prompt: "ready",
      });
      const rev = await manager.spawnWorker({
        conversation_id: "conv-handoff",
        name: "reviewer",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(manager, impl.worker_id, "idle"),
        waitForStatus(manager, rev.worker_id, "idle"),
      ]);

      // 1) Same-turn explicit post_message dedup: reviewer must only receive ONE delivered peer_message
      const revDeliveredBefore = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "delivered").length;

      await manager.followUpWorker(
        impl.worker_id,
        "[POST_PEER:reviewer:explicit-only] [REPLY:@reviewer duplicate-mention]",
        false,
        "conv-handoff",
      );
      await waitForStatus(manager, impl.worker_id, "idle");
      await delay(100);
      await waitForStatus(manager, rev.worker_id, "idle");

      const revDeliveredAfter = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "delivered").length;
      assert.equal(revDeliveredAfter - revDeliveredBefore, 1);

      // 2) Bidirectional ping-pong stops at maxAutoMentionHops (2) and emits a warning
      await manager.followUpWorker(
        impl.worker_id,
        "[REPLY:@reviewer PING_PONG]",
        false,
        "conv-handoff",
      );
      await delay(250);
      await Promise.all([
        waitForStatus(manager, impl.worker_id, "idle"),
        waitForStatus(manager, rev.worker_id, "idle"),
      ]);

      const implEvents = manager.pollEvents(impl.worker_id, 0, "conv-handoff").events;
      assert.ok(
        implEvents.some(
          (e) => e.type === "warning" && (e.text ?? "").includes("Auto-mention hop limit (2)"),
        ),
        "expected hop limit warning event on implementer",
      );

      // 3) User follow-up resets hop counter and delivers again
      const revBeforeReset = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "delivered").length;

      await manager.followUpWorker(
        impl.worker_id,
        "[REPLY:@reviewer post-reset-handoff]",
        false,
        "conv-handoff",
      );
      await waitForStatus(manager, impl.worker_id, "idle");
      await delay(100);
      await waitForStatus(manager, rev.worker_id, "idle");

      const revAfterReset = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "delivered").length;
      assert.equal(revAfterReset - revBeforeReset, 1);

      // 4) Cancelled turn does not auto-handoff
      const revBeforeCancel = revAfterReset;
      await manager.followUpWorker(impl.worker_id, "[SLOW_TASK]", false, "conv-handoff");
      await delay(50);
      await manager.interruptWorker(impl.worker_id, undefined, "conv-handoff");
      await delay(80);
      const revAfterCancel = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "delivered").length;
      assert.equal(revAfterCancel, revBeforeCancel);
    } finally {
      await manager.shutdown();
    }
  });
});

describe("sidebar @mention routing", () => {
  it("contains parseLeadingMention, formatWorkerLabel, follow_up_worker routing, and sendToMain integration", () => {
    const html = fs.readFileSync(path.resolve(__dirname, "..", "ui", "sidebar.html"), "utf8");
    assert.match(html, /function parseLeadingMention\(/);
    assert.match(html, /function formatWorkerLabel\(/);
    assert.match(html, /callServerTool\("follow_up_worker"/);
    assert.match(html, /await sendToMain\(mention\.body\)/);
    assert.match(html, /Send → @main/);
    assert.match(html, /Ambiguous @/);
    assert.match(html, /w\.status !== "closed"/);

    // Extract parseLeadingMention and evaluate it against representative worker states
    const fnMatch = html.match(/function parseLeadingMention\(text\) \{[\s\S]*?\n {2}\}/);
    assert.ok(fnMatch, "expected parseLeadingMention function in ui/sidebar.html");
    const parse = new Function("state", `${fnMatch[0]}\nreturn parseLeadingMention;`)({
      workers: [
        { worker_id: "w-1", name: "implementer", status: "idle" },
        { worker_id: "w-2", name: "Reviewer", status: "running" },
        { worker_id: "w-3", name: "dup", status: "idle" },
        { worker_id: "w-4", name: "dup", status: "idle" },
        { worker_id: "w-5", name: "closed-one", status: "closed" },
      ],
    }) as (text: string) => {
      kind: string;
      target?: string;
      label?: string;
      body: string;
      worker?: { worker_id: string };
    } | null;

    assert.deepEqual(parse("@main status update"), {
      kind: "main",
      target: "main",
      label: "main",
      body: "status update",
    });
    const toRev = parse("@reviewer please check");
    assert.equal(toRev?.kind, "worker");
    assert.equal(toRev?.worker?.worker_id, "w-2");
    assert.equal(toRev?.body, "please check");

    const toId = parse("@w-4 target by id");
    assert.equal(toId?.kind, "worker");
    assert.equal(toId?.worker?.worker_id, "w-4");
    assert.equal(toId?.body, "target by id");

    const ambig = parse("@dup hi");
    assert.equal(ambig?.kind, "ambiguous");

    assert.equal(parse("@closed-one hi"), null);
    assert.equal(parse("regular prompt mentioning @reviewer"), null);
  });
});

function runCtl(
  runtimeDir: string,
  args: string[],
  extraEnv?: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, TETHER_RUNTIME_DIR: runtimeDir, ...extraEnv };
    if (!extraEnv || !("ANTIGRAVITY_CONVERSATION_ID" in extraEnv)) {
      delete env.ANTIGRAVITY_CONVERSATION_ID;
    }
    const child = spawn(WORKER_CTL, args, { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function runMcpSession(
  requests: unknown[],
  extraEnv?: Record<string, string>,
): Promise<Array<{ id?: number; result?: unknown }>> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...extraEnv };
    if (!extraEnv || !("ANTIGRAVITY_CONVERSATION_ID" in extraEnv)) {
      delete env.ANTIGRAVITY_CONVERSATION_ID;
    }
    const child = spawn(MCP_BIN, [], { env });
    const out: Array<{ id?: number; result?: unknown }> = [];
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        out.push(JSON.parse(line));
        if (out.length >= requests.length) {
          child.stdin.end();
        }
      }
    });
    child.on("error", reject);
    child.on("close", () => resolve(out));
    for (const r of requests) {
      child.stdin.write(`${JSON.stringify(r)}\n`);
    }
  });
}
