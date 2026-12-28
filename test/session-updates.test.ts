import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applySessionUpdate } from "../src/session-updates.ts";
import type { WorkerEvent } from "../src/types.ts";
import type { WorkerRecord } from "../src/worker-record.ts";
import { buildWorkerResult } from "../src/worker-views.ts";

function createWorkerFixture(): WorkerRecord {
  const now = "2026-12-28T00:00:00.000Z";
  return {
    workerId: "w-1",
    conversationId: "conv-1",
    depth: 0,
    name: "test-worker",
    cwd: "/tmp/test",
    sessionId: "sess-1",
    model: "gemini-helium",
    thoughtLevel: "high",
    mode: "accept-edits",
    status: "running",
    inFlightPrompts: 1,
    nextSeq: 1,
    events: [],
    pendingSteerSeqs: [],
    pendingPermissions: new Map(),
    toolStates: new Map(),
    modifiedFiles: new Set(),
    assistantChunks: [],
    currentTurnText: "",
    messagedRecipientsThisTurn: new Set(),
    autoMentionHopCount: 0,
    peerQueue: [],
    warnings: [],
    createdAt: now,
    updatedAt: now,
    promptSettleWaiters: [],
  };
}

function createCallbacks(events: WorkerEvent[]) {
  return {
    markPendingSteersApplied: () => {},
    appendEvent: (worker: WorkerRecord, event: Omit<WorkerEvent, "seq" | "ts">): WorkerEvent => {
      const full: WorkerEvent = {
        ...event,
        seq: worker.nextSeq++,
        ts: "2026-12-28T00:00:00.000Z",
      };
      worker.events.push(full);
      events.push(full);
      return full;
    },
  };
}

describe("applySessionUpdate tool title preservation", () => {
  it("preserves existing title in toolStates, tool_summary, and events when tool_call_update omits title and name", () => {
    const worker = createWorkerFixture();
    const events: WorkerEvent[] = [];
    const callbacks = createCallbacks(events);

    applySessionUpdate(
      worker,
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "Read package.json",
        status: "in_progress",
      },
      callbacks,
    );
    applySessionUpdate(
      worker,
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
      },
      callbacks,
    );

    assert.deepEqual(worker.toolStates.get("tc-1"), {
      title: "Read package.json",
      status: "completed",
    });
    assert.deepEqual(buildWorkerResult(worker, []).tool_summary, [
      { tool_call_id: "tc-1", title: "Read package.json", status: "completed" },
    ]);
    assert.equal(events[1]?.title, "Read package.json");
  });

  it("preserves existing title when tool_call_update sends empty string or raw toolCallId", () => {
    const worker = createWorkerFixture();
    const events: WorkerEvent[] = [];
    const callbacks = createCallbacks(events);

    applySessionUpdate(
      worker,
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc-2",
        title: "Run unit tests",
        status: "in_progress",
      },
      callbacks,
    );
    applySessionUpdate(
      worker,
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-2",
        title: "",
        status: "in_progress",
      },
      callbacks,
    );
    applySessionUpdate(
      worker,
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-2",
        title: "tc-2",
        status: "completed",
      },
      callbacks,
    );

    assert.deepEqual(worker.toolStates.get("tc-2"), {
      title: "Run unit tests",
      status: "completed",
    });
    assert.equal(events[1]?.title, "Run unit tests");
    assert.equal(events[2]?.title, "Run unit tests");
  });

  it("upgrades fallback toolCallId title and accepts explicit new title or name", () => {
    const worker = createWorkerFixture();
    const events: WorkerEvent[] = [];
    const callbacks = createCallbacks(events);

    applySessionUpdate(
      worker,
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc-3",
        status: "in_progress",
      },
      callbacks,
    );
    assert.deepEqual(worker.toolStates.get("tc-3"), {
      title: "tc-3",
      status: "in_progress",
    });

    applySessionUpdate(
      worker,
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-3",
        title: "Inspect diff",
        status: "in_progress",
      },
      callbacks,
    );
    assert.deepEqual(worker.toolStates.get("tc-3"), {
      title: "Inspect diff",
      status: "in_progress",
    });

    applySessionUpdate(
      worker,
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-3",
        name: "Inspect diff (final)",
        status: "completed",
      },
      callbacks,
    );
    assert.deepEqual(worker.toolStates.get("tc-3"), {
      title: "Inspect diff (final)",
      status: "completed",
    });
  });

  it("falls back to toolCallId when no prior title exists and leaves empty toolCallId out of toolStates", () => {
    const worker = createWorkerFixture();
    const events: WorkerEvent[] = [];
    const callbacks = createCallbacks(events);

    applySessionUpdate(
      worker,
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-missing",
        status: "completed",
      },
      callbacks,
    );
    assert.deepEqual(worker.toolStates.get("tc-missing"), {
      title: "tc-missing",
      status: "completed",
    });

    applySessionUpdate(
      worker,
      {
        sessionUpdate: "tool_call",
        title: "Anonymous step",
        status: "completed",
      },
      callbacks,
    );
    assert.equal(worker.toolStates.has(""), false);
    assert.equal(events[1]?.title, "Anonymous step");
  });
});
