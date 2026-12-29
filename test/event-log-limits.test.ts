import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { startDaemon } from "../src/daemon.ts";
import {
  boundWorkerResultPayload,
  fitEventToBudget,
  jsonByteLength,
  measureToolResultBytes,
  truncateEventFields,
  truncateUtf8String,
} from "../src/event-limits.ts";
import {
  MAX_EVENT_FIELD_BYTES,
  MAX_TOOL_RESULT_BYTES,
  WorkerError,
  type PaneSummaryResult,
  type PollEventsResult,
  type WorkerEvent,
  type WorkerResultPayload,
} from "../src/types.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import type { WorkerRecord } from "../src/worker-record.ts";
import { createSidebarHarness } from "./helpers/sidebar-harness.ts";
import { MOCK_ACP, runMcpSession, waitForStatus } from "./helpers/worker-test-utils.ts";

interface McpCallReply<T = unknown> {
  id?: number;
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: T;
  };
}

function getWorkerRecord(manager: WorkerManager, workerId: string): WorkerRecord {
  const workers = (manager as unknown as { workers: Map<string, WorkerRecord> }).workers;
  const record = workers.get(workerId);
  assert.ok(record, `expected WorkerRecord for ${workerId}`);
  return record;
}

function emitMockSessionUpdate(
  manager: WorkerManager,
  sessionId: string,
  update: Record<string, unknown>,
): void {
  (
    manager as unknown as { handleSessionUpdate: (params: Record<string, unknown>) => void }
  ).handleSessionUpdate({ sessionId, update });
}

describe("event log size limits and paging (#151)", () => {
  it("keeps open_workers_pane, spawn_worker, and paged poll_events well below 1 MiB for a >2.3 MiB log", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-limit-"));
    const daemon = await startDaemon({
      runtimeDir,
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      enableLoopbackMcp: false,
    });

    try {
      const convId = "conv-large-log";
      const spawned = await daemon.manager.spawnWorker({
        conversation_id: convId,
        name: "noisy-worker",
        prompt: "ready",
      });
      await waitForStatus(daemon.manager, spawned.worker_id, "idle");

      const record = getWorkerRecord(daemon.manager, spawned.worker_id);
      const toolCount = 300;
      const chunk8k = "x".repeat(8 * 1024);
      for (let i = 0; i < toolCount; i += 1) {
        emitMockSessionUpdate(daemon.manager, record.sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: `tc-${i}`,
          title: `Tool #${i}`,
          status: "completed",
          rawOutput: { output: chunk8k, index: i },
        });
      }

      const rawLogBytes = jsonByteLength(record.events);
      assert.ok(
        rawLogBytes > 2 * 1024 * 1024,
        `expected raw event log > 2 MiB, got ${rawLogBytes}`,
      );

      // 1) open_workers_pane and prompt-less spawn_worker return summary only (no events/next_seq).
      const summaryReplies = (await runMcpSession(
        [
          { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "open_workers_pane", arguments: { conversation_id: convId } },
          },
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "spawn_worker", arguments: { conversation_id: convId } },
          },
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "spawn_worker",
              arguments: { conversation_id: convId, name: "second", prompt: "ready" },
            },
          },
        ],
        { TELRA_RUNTIME_DIR: runtimeDir },
      )) as McpCallReply<PaneSummaryResult & Partial<PollEventsResult>>[];

      for (const reqId of [2, 3, 4]) {
        const reply = summaryReplies.find((r) => r.id === reqId);
        assert.ok(reply?.result, `expected reply for id=${reqId}`);
        assert.equal(reply.result.isError, undefined);
        const bytes = jsonByteLength(reply.result);
        assert.ok(
          bytes <= MAX_TOOL_RESULT_BYTES,
          `id=${reqId} exceeded MAX_TOOL_RESULT_BYTES: ${bytes} > ${MAX_TOOL_RESULT_BYTES}`,
        );
        assert.equal(reply.result.structuredContent?.events, undefined);
        assert.equal(reply.result.structuredContent?.next_seq, undefined);
        assert.ok((reply.result.structuredContent?.workers?.length ?? 0) >= 1);
      }

      // 2) poll_events pages through the full log using next_seq and has_more.
      const collected: WorkerEvent[] = [];
      let sinceSeq = 0;
      let pages = 0;
      let hasMore = true;

      while (hasMore) {
        assert.ok(pages < 100, "too many pages while draining event log");
        const replies = (await runMcpSession(
          [
            { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
            {
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: {
                name: "poll_events",
                arguments: {
                  conversation_id: convId,
                  worker_id: spawned.worker_id,
                  since_seq: sinceSeq,
                },
              },
            },
          ],
          { TELRA_RUNTIME_DIR: runtimeDir },
        )) as McpCallReply<PollEventsResult>[];

        const reply = replies.find((r) => r.id === 2);
        assert.ok(reply?.result, `expected poll_events reply on page ${pages + 1}`);
        assert.equal(reply.result.isError, undefined);
        const pageBytes = jsonByteLength(reply.result);
        assert.ok(
          pageBytes <= MAX_TOOL_RESULT_BYTES,
          `poll_events page ${pages + 1} exceeded limit: ${pageBytes} > ${MAX_TOOL_RESULT_BYTES}`,
        );
        const sc = reply.result.structuredContent;
        assert.ok(sc, "expected structuredContent");
        assert.ok(sc.next_seq >= sinceSeq, "next_seq must never regress");
        if (sc.has_more) {
          assert.ok(sc.events.length > 0, "has_more page must make forward progress");
          assert.equal(sc.next_seq, sc.events.at(-1)?.seq);
        }
        collected.push(...sc.events);
        sinceSeq = sc.next_seq;
        hasMore = Boolean(sc.has_more);
        pages += 1;
      }

      assert.ok(pages > 5, `expected multiple pages for >2 MiB log, got ${pages}`);
      assert.equal(collected.length, record.events.length);
      assert.deepEqual(
        collected.map((e) => e.seq),
        record.events.map((e) => e.seq),
      );
      const toolEvents = collected.filter((e) => e.type === "tool_call");
      assert.equal(toolEvents.length, toolCount);
      assert.equal((toolEvents[0]?.raw_output as { output?: string })?.output?.length, 8 * 1024);
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("truncates oversized string, object, diff, and JSON-escaped payloads with visible markers and intact surrogates", () => {
    const hugeStr = `${"a".repeat(MAX_EVENT_FIELD_BYTES)}🚀${"b".repeat(MAX_EVENT_FIELD_BYTES)}`;
    const truncatedStr = truncateUtf8String(hugeStr, 512, { jsonEncoded: true });
    assert.ok(jsonByteLength(truncatedStr) <= 512);
    assert.match(truncatedStr, /\.\.\. \[truncated \d+ bytes\]/);
    assert.equal(truncatedStr.includes("\uFFFD"), false);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(truncatedStr));

    // Quotes and newlines expand when JSON-encoded; budget must still hold.
    const quoted = '"\n\\'.repeat(20_000);
    const truncatedQuoted = truncateUtf8String(quoted, 1024, { jsonEncoded: true });
    assert.ok(jsonByteLength(truncatedQuoted) <= 1024);
    assert.match(truncatedQuoted, /\.\.\. \[truncated \d+ bytes\]/);

    // Surrogate pair right at tail boundary.
    const tailStr = `start-${"🚀".repeat(500)}-end`;
    const truncatedTail = truncateUtf8String(tailStr, 256, { jsonEncoded: true, keepTail: true });
    assert.ok(jsonByteLength(truncatedTail) <= 256);
    assert.match(truncatedTail, /\.\.\. \[truncated \d+ bytes\]/);
    assert.ok(truncatedTail.endsWith("-end"));
    assert.ok(!/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(truncatedTail));

    // Object raw_output & diff event fields.
    const event = truncateEventFields({
      type: "tool_call",
      tool_call_id: "tc-big",
      title: "Huge command",
      status: "completed",
      raw_output: { stdout: "z".repeat(MAX_EVENT_FIELD_BYTES * 3) },
      old_text: "old\n".repeat(MAX_EVENT_FIELD_BYTES),
      new_text: "new\n".repeat(MAX_EVENT_FIELD_BYTES),
    });
    const out = event.raw_output as {
      _truncated?: boolean;
      original_bytes?: number;
      preview?: string;
    };
    assert.equal(out._truncated, true);
    assert.ok((out.original_bytes ?? 0) > MAX_EVENT_FIELD_BYTES);
    assert.match(out.preview ?? "", /\.\.\. \[truncated \d+ bytes\]/);
    assert.ok(jsonByteLength(event.raw_output) <= MAX_EVENT_FIELD_BYTES);
    assert.match(event.old_text ?? "", /\.\.\. \[truncated \d+ bytes\]/);
    assert.match(event.new_text ?? "", /\.\.\. \[truncated \d+ bytes\]/);

    // fitEventToBudget bounds even an event pushed directly with huge fields.
    const directOversized: WorkerEvent = {
      seq: 42,
      ts: "2026-12-29T00:00:00.000Z",
      type: "tool_call",
      tool_call_id: "tc-direct",
      status: "completed",
      raw_output: "y".repeat(500_000),
    };
    const fitted = fitEventToBudget(directOversized, 4096);
    assert.equal(fitted.seq, 42);
    assert.ok(jsonByteLength(fitted) <= 4096);
    assert.match(JSON.stringify(fitted), /\.\.\. \[truncated \d+ bytes\]/);
  });

  it("bounds get_worker_result below MAX_TOOL_RESULT_BYTES when final_message or tool_summary is huge", () => {
    const bigPayload: WorkerResultPayload = {
      worker_id: "w-1",
      conversation_id: "conv-1",
      depth: 0,
      name: "big-result",
      status: "idle",
      model: "gemini-helium",
      thought_level: "high",
      mode: "auto",
      final_message: "line\n".repeat(200_000),
      modified_files: ["a.ts"],
      tool_summary: Array.from({ length: 4000 }, (_, i) => ({
        tool_call_id: `tc-${i}`,
        title: `Run step ${i} with some extra description text`,
        status: "completed",
      })),
      warnings: [],
      last_seq: 4000,
      main_messages: [],
    };

    const bounded = boundWorkerResultPayload(bigPayload, MAX_TOOL_RESULT_BYTES);
    assert.ok(measureToolResultBytes(bounded) <= MAX_TOOL_RESULT_BYTES);
    assert.match(bounded.final_message, /\.\.\. \[truncated \d+ bytes\]/);
    assert.equal(bounded.tool_summary.at(-1)?.tool_call_id, "_truncated");
  });

  it("releases closed worker buffers, ignores late updates, and evicts oldest closed workers FIFO", async () => {
    const manager = new WorkerManager({
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      enableLoopbackMcp: false,
      maxClosedWorkers: 2,
    });
    try {
      const w1 = await manager.spawnWorker({
        conversation_id: "conv-mem",
        name: "w1",
        prompt: "ok",
      });
      await waitForStatus(manager, w1.worker_id, "idle");
      const r1 = getWorkerRecord(manager, w1.worker_id);
      const r1Session = r1.sessionId;
      for (let i = 0; i < 20; i += 1) {
        emitMockSessionUpdate(manager, r1Session, {
          sessionUpdate: "tool_call",
          toolCallId: `tc-${i}`,
          title: `Tool ${i}`,
          status: "completed",
          rawOutput: "o".repeat(4096),
        });
      }
      const seqBeforeClose = r1.nextSeq - 1;
      assert.ok(r1.events.length >= 20);
      assert.ok(r1.toolStates.size >= 20);

      await manager.closeWorker(w1.worker_id, "conv-mem");
      assert.equal(r1.events.length, 0);
      assert.equal(r1.assistantChunks.length, 0);
      assert.equal(r1.currentTurnText, "");
      assert.equal(r1.toolStates.size, 0);
      assert.equal(r1.modifiedFiles.size, 0);

      // Late session updates for the closed worker are ignored.
      emitMockSessionUpdate(manager, r1Session, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-late",
        title: "Late tool",
        status: "completed",
        rawOutput: "late",
      });
      assert.equal(r1.events.length, 0);
      assert.equal(r1.toolStates.size, 0);

      // pollEvents keeps next_seq monotonic with zero events and has_more: false.
      const closedPoll = manager.pollEvents(w1.worker_id, 0, "conv-mem");
      assert.equal(closedPoll.events.length, 0);
      assert.equal(closedPoll.has_more, false);
      assert.ok(closedPoll.next_seq >= seqBeforeClose);

      // Closing two more workers evicts w1 FIFO (maxClosedWorkers = 2).
      const w2 = await manager.spawnWorker({
        conversation_id: "conv-mem",
        name: "w2",
        prompt: "ok",
      });
      const w3 = await manager.spawnWorker({
        conversation_id: "conv-mem",
        name: "w3",
        prompt: "ok",
      });
      const openW = await manager.spawnWorker({
        conversation_id: "conv-mem",
        name: "open",
        prompt: "ok",
      });
      await Promise.all([
        waitForStatus(manager, w2.worker_id, "idle"),
        waitForStatus(manager, w3.worker_id, "idle"),
        waitForStatus(manager, openW.worker_id, "idle"),
      ]);
      await manager.closeWorker(w2.worker_id, "conv-mem");
      await manager.closeWorker(w3.worker_id, "conv-mem");

      const remainingIds = manager.listWorkers("conv-mem").map((w) => w.worker_id);
      assert.equal(remainingIds.includes(w1.worker_id), false);
      assert.equal(remainingIds.includes(w2.worker_id), true);
      assert.equal(remainingIds.includes(w3.worker_id), true);
      assert.equal(remainingIds.includes(openW.worker_id), true);
      assert.throws(
        () => manager.getWorkerResult(w1.worker_id, undefined, "conv-mem"),
        (err: unknown) => err instanceof WorkerError && err.code === "WORKER_NOT_FOUND",
      );
    } finally {
      await manager.shutdown();
    }
  });
});

describe("sidebar multi-page event loading (#151)", () => {
  it("loads the full history across back-to-back polls when has_more is true and stops if cursor stalls", async () => {
    const convId = "conv-pages";
    const harness = createSidebarHarness({ autoInit: true, conversationId: convId });
    await harness.flush();

    const getPolls = () =>
      harness.postedMessages.filter(
        (m) => m.method === "tools/call" && (m.params as { name?: string }).name === "poll_events",
      );

    // Summary-only open_workers_pane tool result (no events, no next_seq) must not advance cursor.
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: convId,
          workers: [{ worker_id: "w-1", name: "long-worker", status: "idle" }],
          active_worker_id: "w-1",
        },
      },
    });
    await harness.flush();

    const poll1 = getPolls().at(-1);
    assert.ok(poll1 && typeof poll1.id === "number");
    assert.equal((poll1.params as { arguments?: { since_seq?: number } }).arguments?.since_seq, 0);

    // Page 1 (has_more: true) triggers an immediate next poll with since_seq: 2.
    harness.respond(poll1.id, {
      structuredContent: {
        conversation_id: convId,
        workers: [{ worker_id: "w-1", name: "long-worker", status: "idle" }],
        active_worker_id: "w-1",
        events: [
          { seq: 1, ts: "2026-12-29T00:00:01.000Z", type: "user_prompt", text: "first prompt" },
          { seq: 2, ts: "2026-12-29T00:00:02.000Z", type: "assistant_chunk", text: "part 1 " },
        ],
        pending_permissions: [],
        next_seq: 2,
        has_more: true,
        main_messages: [],
      },
    });
    await harness.flush();

    assert.equal(getPolls().length, 2);
    const poll2 = getPolls().at(-1);
    assert.ok(poll2 && typeof poll2.id === "number");
    assert.equal((poll2.params as { arguments?: { since_seq?: number } }).arguments?.since_seq, 2);

    // Page 2 (has_more: false) finishes loading history.
    harness.respond(poll2.id, {
      structuredContent: {
        conversation_id: convId,
        workers: [{ worker_id: "w-1", name: "long-worker", status: "idle" }],
        active_worker_id: "w-1",
        events: [
          { seq: 3, ts: "2026-12-29T00:00:03.000Z", type: "assistant_chunk", text: "part 2" },
        ],
        pending_permissions: [],
        next_seq: 3,
        has_more: false,
        main_messages: [],
      },
    });
    await harness.flush();

    assert.equal(getPolls().length, 2);
    const stream = harness.elementsById.get("stream") as {
      children: Array<{
        children: Array<{
          textContent?: string;
          innerHTML?: string;
          children?: Array<{ textContent?: string; innerHTML?: string }>;
        }>;
      }>;
    };
    const rendered = JSON.stringify(stream.children);
    assert.match(rendered, /first prompt/);
    assert.match(rendered, /part 1 part 2/);

    // Guard: if a server reports has_more: true without advancing next_seq, do not tight-loop.
    harness.runPollTimer();
    await harness.flush();
    assert.equal(getPolls().length, 3);
    const poll3 = getPolls().at(-1);
    assert.ok(poll3 && typeof poll3.id === "number");
    harness.respond(poll3.id, {
      structuredContent: {
        conversation_id: convId,
        workers: [{ worker_id: "w-1", name: "long-worker", status: "idle" }],
        active_worker_id: "w-1",
        events: [],
        pending_permissions: [],
        next_seq: 3,
        has_more: true,
        main_messages: [],
      },
    });
    await harness.flush();
    assert.equal(getPolls().length, 3);
  });
});
