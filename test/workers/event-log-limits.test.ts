import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { startDaemon } from "../../src/daemon.ts";
import { jsonByteLength } from "../../src/workers/event-limits.ts";
import {
  MAX_TOOL_RESULT_BYTES,
  type PaneSummaryResult,
  type PollEventsResult,
  type WorkerEvent,
} from "../../src/types.ts";
import { emitMockSessionUpdate } from "../helpers/session-update.ts";
import {
  MOCK_ACP,
  runMcpSession,
  waitForStatus,
  UI_CAPABILITIES,
} from "../helpers/worker-test-utils.ts";

interface McpCallReply<T = unknown> {
  id?: number;
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: T;
  };
}

describe("tool results for a long-running worker (#151)", () => {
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

      const record = daemon.manager.listWorkers(convId)[0];
      const toolCount = 300;
      const chunk8k = "x".repeat(8 * 1024);
      assert.ok(record);
      for (let i = 0; i < toolCount; i += 1) {
        emitMockSessionUpdate(daemon.manager, record.session_id, {
          sessionUpdate: "tool_call",
          toolCallId: `tc-${i}`,
          title: `Tool #${i}`,
          status: "completed",
          rawOutput: { output: chunk8k, index: i },
        });
      }

      const logged = daemon.manager.listWorkers(convId)[0]?.last_seq ?? 0;
      const rawLogBytes = toolCount * jsonByteLength(chunk8k);
      assert.ok(
        rawLogBytes > 2 * 1024 * 1024,
        `expected raw event log > 2 MiB, got ${rawLogBytes}`,
      );

      // 1) open_workers_pane and prompt-less spawn_worker return summary only (no events/next_seq).
      const summaryReplies = (await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { capabilities: UI_CAPABILITIES },
          },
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
            {
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: { capabilities: UI_CAPABILITIES },
            },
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
      assert.equal(collected.length, logged);
      assert.deepEqual(
        collected.map((e) => e.seq),
        collected.map((_, i) => i + 1),
      );
      const toolEvents = collected.filter((e) => e.type === "tool_call");
      assert.equal(toolEvents.length, toolCount);
      assert.equal((toolEvents[0]?.raw_output as { output?: string })?.output?.length, 8 * 1024);
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
