import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applySessionUpdate } from "../../src/workers/session-updates.ts";
import type { WorkerEvent } from "../../src/types.ts";
import type { WorkerRecord } from "../../src/workers/worker-record.ts";
import { buildWorkerResult } from "../../src/workers/worker-views.ts";
import { createManager, waitForStatus } from "../helpers/worker-test-utils.ts";

function createWorkerFixture(): WorkerRecord {
  const now = "2026-12-28T00:00:00.000Z";
  return {
    workerId: "w-1",
    conversationId: "conv-1",
    ancestorIds: [],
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
    permissionRules: [],
    mcpCalls: new Map(),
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

it("replaces picker choices on a session update and keeps the enforced mode", () => {
  const worker = createWorkerFixture();
  worker.choices = { model: [{ value: "old", name: "Old" }] };
  applySessionUpdate(
    worker,
    {
      sessionUpdate: "config_option_update",
      configOptions: [
        {
          id: "mode",
          type: "select",
          currentValue: "auto",
          options: [
            { value: "auto", name: "Automatic" },
            { value: "unranked", name: "Unknown" },
          ],
        },
        {
          id: "thought_level",
          type: "select",
          currentValue: "low",
          options: [{ group: "m", name: "Model", options: [{ value: "low", name: "Quick" }] }],
        },
      ],
    },
    createCallbacks([]),
  );
  assert.deepEqual(worker.choices, {
    mode: [{ value: "auto", name: "Automatic" }],
    thought_level: [{ value: "low", name: "Quick", group: "m" }],
  });
  assert.equal(worker.thoughtLevel, "low");
  assert.equal(worker.mode, "accept-edits");
});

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

describe("buildWorkerResult turn selection", () => {
  it("returns only the latest completed turn by default and joins all turns when allTurns is true", () => {
    const worker = createWorkerFixture();
    worker.status = "idle";
    worker.inFlightPrompts = 0;
    assert.equal(buildWorkerResult(worker, []).final_message, "");

    worker.assistantChunks = ["turn:one", "turn:two\nline-two"];
    assert.equal(buildWorkerResult(worker, []).final_message, "turn:two\nline-two");
    assert.equal(buildWorkerResult(worker, [], 1).final_message, "line-two");
    assert.equal(
      buildWorkerResult(worker, [], undefined, undefined, true).final_message,
      "turn:one\n\nturn:two\nline-two",
    );
    assert.equal(
      buildWorkerResult(worker, [], 3, undefined, true).final_message,
      "\nturn:two\nline-two",
    );
  });

  it("returns in-progress turn text when non-blank and falls back to the last completed turn before any text arrives", () => {
    const worker = createWorkerFixture();
    worker.assistantChunks = ["turn:one"];

    worker.currentTurnText = "";
    assert.equal(buildWorkerResult(worker, []).final_message, "turn:one");

    worker.currentTurnText = "   \n  ";
    assert.equal(buildWorkerResult(worker, []).final_message, "turn:one");

    worker.currentTurnText = "partial two";
    assert.equal(buildWorkerResult(worker, []).final_message, "partial two");
    assert.equal(
      buildWorkerResult(worker, [], undefined, undefined, true).final_message,
      "turn:one\n\npartial two",
    );
  });
});

describe("context usage indicator", () => {
  it("tracks valid usage_update notifications, updates across turns, and ignores invalid payloads", async () => {
    const manager = createManager();
    try {
      const worker = await manager.spawnWorker({
        conversation_id: "conv-usage",
        name: "usage-worker",
        prompt: "initial without usage",
      });
      await waitForStatus(manager, worker.worker_id, "idle");

      const initialPoll = manager.pollEvents(worker.worker_id, 0, "conv-usage");
      const initialSummary = initialPoll.workers.find((w) => w.worker_id === worker.worker_id);
      assert.equal(initialSummary?.context_usage, undefined);

      await manager.followUpWorker(
        worker.worker_id,
        "[EMIT_USAGE:53000:200000]",
        false,
        "conv-usage",
      );
      await waitForStatus(manager, worker.worker_id, "idle");

      const afterFirst = manager.pollEvents(worker.worker_id, 0, "conv-usage");
      const firstSummary = afterFirst.workers.find((w) => w.worker_id === worker.worker_id);
      assert.deepEqual(firstSummary?.context_usage, { used: 53000, size: 200000 });

      await manager.followUpWorker(worker.worker_id, "[EMIT_INVALID_USAGE]", false, "conv-usage");
      await waitForStatus(manager, worker.worker_id, "idle");

      const afterInvalid = manager.pollEvents(worker.worker_id, 0, "conv-usage");
      const invalidSummary = afterInvalid.workers.find((w) => w.worker_id === worker.worker_id);
      assert.deepEqual(invalidSummary?.context_usage, { used: 53000, size: 200000 });

      await manager.followUpWorker(
        worker.worker_id,
        "[EMIT_USAGE:184000:200000]",
        false,
        "conv-usage",
      );
      await waitForStatus(manager, worker.worker_id, "idle");

      const afterSecond = manager.pollEvents(worker.worker_id, 0, "conv-usage");
      const secondSummary = afterSecond.workers.find((w) => w.worker_id === worker.worker_id);
      assert.deepEqual(secondSummary?.context_usage, { used: 184000, size: 200000 });
    } finally {
      await manager.shutdown();
    }
  });
});
