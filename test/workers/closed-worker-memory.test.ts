import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { jsonByteLength } from "../../src/workers/event-limits.ts";
import { MAX_CLOSED_WORKER_ENTRIES, MAX_EVENT_FIELD_BYTES, WorkerError } from "../../src/types.ts";
import { WorkerManager } from "../../src/workers/worker-manager.ts";
import type { WorkerRecord } from "../../src/workers/worker-record.ts";
import type { WorkerRegistry } from "../../src/workers/worker-registry.ts";
import { spawnScopedPair, startTestDaemon } from "../helpers/daemon-test-utils.ts";
import { emitMockSessionUpdate } from "../helpers/session-update.ts";
import { createManager, MOCK_ACP, waitForStatus } from "../helpers/worker-test-utils.ts";

function getWorkerRecord(manager: WorkerManager, workerId: string): WorkerRecord {
  const { registry } = manager as unknown as { registry: WorkerRegistry };
  const record = registry.workers.get(workerId);
  assert.ok(record, `expected WorkerRecord for ${workerId}`);
  return record;
}

describe("closed worker memory (#151)", () => {
  it("applies maxClosedWorkers to the daemon in the order workers close", async () => {
    const { daemon, close } = await startTestDaemon({ maxClosedWorkers: 1 });
    try {
      const { manager } = daemon;
      const { wConvA, wConvB } = await spawnScopedPair(manager);

      // Close in reverse order so eviction by creation time would keep the wrong worker.
      await manager.closeWorker(wConvB.worker_id);
      await manager.closeWorker(wConvA.worker_id);
      assert.deepEqual(
        manager.listWorkers().map((worker) => worker.worker_id),
        [wConvA.worker_id],
      );
    } finally {
      await close();
    }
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
      assert.equal(r1.assistantChunks.length, 1);
      assert.equal(r1.currentTurnText, "");
      const keptTools = r1.toolStates.size;

      // Late session updates for the closed worker are ignored.
      emitMockSessionUpdate(manager, r1Session, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-late",
        title: "Late tool",
        status: "completed",
        rawOutput: "late",
      });
      assert.equal(r1.events.length, 0);
      assert.equal(r1.toolStates.size, keptTools);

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

  it("still returns a closed worker's latest answer, capped, with its tool calls and files", async () => {
    const manager = createManager({ enableLoopbackMcp: false });
    try {
      const spawned = await manager.spawnWorker({
        conversation_id: "conv-mem",
        name: "w1",
        prompt: "ready",
      });
      await waitForStatus(manager, spawned.worker_id, "idle");
      const record = getWorkerRecord(manager, spawned.worker_id);
      for (let i = 0; i < 2 * MAX_CLOSED_WORKER_ENTRIES; i += 1) {
        emitMockSessionUpdate(manager, record.sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: `tc-${i}`,
          title: `Tool ${i}`,
          status: "completed",
          content: [{ type: "diff", path: `file-${i}.ts`, newText: "x" }],
        });
      }
      emitMockSessionUpdate(manager, record.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `${"long ".repeat(MAX_EVENT_FIELD_BYTES)}conclusion` },
      });

      await manager.closeWorker(spawned.worker_id, "conv-mem");

      const result = manager.getWorkerResult(spawned.worker_id, undefined, "conv-mem");
      assert.ok(result.final_message.endsWith("conclusion"));
      assert.match(result.final_message, /^\.\.\. \[truncated \d+ bytes\]/);
      assert.ok(jsonByteLength(result.final_message) <= MAX_EVENT_FIELD_BYTES);
      assert.equal(result.tool_summary.length, MAX_CLOSED_WORKER_ENTRIES);
      assert.equal(result.tool_summary.at(-1)?.title, `Tool ${2 * MAX_CLOSED_WORKER_ENTRIES - 1}`);
      assert.equal(result.modified_files.length, MAX_CLOSED_WORKER_ENTRIES);
    } finally {
      await manager.shutdown();
    }
  });
});
