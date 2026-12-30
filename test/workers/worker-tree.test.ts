import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatWorkerTree,
  orderWorkersByHierarchy,
  type WorkerTreeEntry,
} from "../../src/workers/worker-tree.ts";

function makeWorker(worker_id: string, overrides: Partial<WorkerTreeEntry> = {}): WorkerTreeEntry {
  return {
    worker_id,
    name: overrides.name ?? worker_id,
    status: overrides.status ?? "idle",
    mode: overrides.mode ?? "default",
    ...overrides,
  };
}

describe("orderWorkersByHierarchy", () => {
  it("returns an empty array for empty input", () => {
    assert.deepEqual(orderWorkersByHierarchy([]), []);
  });

  it("preserves input order for a flat list without mutating input", () => {
    const input = [makeWorker("w-1"), makeWorker("w-2"), makeWorker("w-3")];
    const snapshot = [...input];
    const ordered = orderWorkersByHierarchy(input);
    assert.deepEqual(
      ordered.map((w) => w.worker_id),
      ["w-1", "w-2", "w-3"],
    );
    assert.deepEqual(input, snapshot);
    assert.notEqual(ordered, input);
  });

  it("groups a 3-level tree depth-first even when input is interleaved", () => {
    const input = [
      makeWorker("gc-1", { parent_worker_id: "child-1", depth: 2 }),
      makeWorker("child-2", { parent_worker_id: "root-1", depth: 1 }),
      makeWorker("root-1", { depth: 0 }),
      makeWorker("gc-2", { parent_worker_id: "child-1", depth: 2 }),
      makeWorker("child-1", { parent_worker_id: "root-1", depth: 1 }),
      makeWorker("root-2", { depth: 0 }),
    ];
    const ordered = orderWorkersByHierarchy(input);
    assert.deepEqual(
      ordered.map((w) => w.worker_id),
      ["root-1", "child-2", "child-1", "gc-1", "gc-2", "root-2"],
    );
  });

  it("promotes orphans with missing or closed parents to top level without dropping workers", () => {
    const input = [
      makeWorker("orphan-missing", { parent_worker_id: "gone", depth: 1 }),
      makeWorker("closed-parent", { status: "closed", depth: 0 }),
      makeWorker("orphan-closed", { parent_worker_id: "closed-parent", depth: 1 }),
      makeWorker("root", { depth: 0 }),
      makeWorker("child-of-orphan", { parent_worker_id: "orphan-closed", depth: 2 }),
    ];
    const ordered = orderWorkersByHierarchy(input);
    assert.deepEqual(
      ordered.map((w) => w.worker_id),
      ["orphan-missing", "closed-parent", "orphan-closed", "child-of-orphan", "root"],
    );
  });

  it("terminates cleanly on self-cycles and multi-node cycles without dropping entries", () => {
    const selfCycle = [makeWorker("self", { parent_worker_id: "self", depth: 1 })];
    assert.deepEqual(
      orderWorkersByHierarchy(selfCycle).map((w) => w.worker_id),
      ["self"],
    );

    const threeCycle = [
      makeWorker("a", { parent_worker_id: "c", depth: 1 }),
      makeWorker("b", { parent_worker_id: "a", depth: 2 }),
      makeWorker("c", { parent_worker_id: "b", depth: 1 }),
      makeWorker("d", { parent_worker_id: "b", depth: 2 }),
    ];
    const ordered = orderWorkersByHierarchy(threeCycle);
    assert.deepEqual(
      ordered.map((w) => w.worker_id),
      ["a", "b", "c", "d"],
    );
  });
});

describe("formatWorkerTree", () => {
  it("returns a concise message when empty", () => {
    assert.equal(formatWorkerTree([]), "No workers.");
  });

  it("formats a flat list without box-drawing connectors", () => {
    const output = formatWorkerTree([
      makeWorker("w-1", {
        name: "alpha",
        status: "running",
        mode: "accept-edits",
        model: "gemini-helium",
        thought_level: "high",
      }),
      makeWorker("w-2", {
        name: "beta",
        status: "idle",
        mode: "default",
        model: "gemini-4-neon",
      }),
      makeWorker("w-3", {
        name: "gamma",
        status: "idle",
        mode: "plan",
        thought_level: "low",
      }),
      makeWorker("w-4", {
        name: "delta",
        status: "error",
        mode: "auto",
      }),
      makeWorker("w-5", {
        name: "boot",
        status: "starting",
        mode: "",
      }),
      makeWorker("w-6", {
        name: "boot-model",
        status: "starting",
        mode: "   ",
        model: "gemini-helium",
      }),
    ]);

    assert.equal(
      output,
      [
        "alpha (w-1) [running, accept-edits, gemini-helium/high]",
        "beta (w-2) [idle, default, gemini-4-neon]",
        "gamma (w-3) [idle, plan, low]",
        "delta (w-4) [error, auto]",
        "boot (w-5) [starting]",
        "boot-model (w-6) [starting, gemini-helium]",
      ].join("\n"),
    );
  });

  it("formats a 3-level interleaved tree with box-drawing connectors", () => {
    const output = formatWorkerTree([
      makeWorker("w-gc-1", {
        name: "visual",
        parent_worker_id: "w-c-1",
        depth: 2,
        status: "idle",
        mode: "default",
      }),
      makeWorker("w-c-1", {
        name: "impl",
        parent_worker_id: "w-root",
        depth: 1,
        status: "running",
        mode: "accept-edits",
      }),
      makeWorker("w-root", {
        name: "coord",
        depth: 0,
        status: "idle",
        mode: "auto",
        model: "gemini-helium",
        thought_level: "high",
      }),
      makeWorker("w-gc-2", {
        name: "check",
        parent_worker_id: "w-c-1",
        depth: 2,
        status: "needs_permission",
        mode: "default",
      }),
      makeWorker("w-c-2", {
        name: "review",
        parent_worker_id: "w-root",
        depth: 1,
        status: "idle",
        mode: "default",
        model: "gemini-4-neon",
        thought_level: "high",
      }),
      makeWorker("w-gc-3", {
        name: "audit",
        parent_worker_id: "w-c-2",
        depth: 2,
        status: "idle",
        mode: "default",
      }),
      makeWorker("w-root-2", {
        name: "solo",
        depth: 0,
        status: "idle",
        mode: "plan",
      }),
    ]);

    assert.equal(
      output,
      [
        "coord (w-root) [idle, auto, gemini-helium/high]",
        "├─ impl (w-c-1) [running, accept-edits]",
        "│  ├─ visual (w-gc-1) [idle, default]",
        "│  └─ check (w-gc-2) [needs_permission, default]",
        "└─ review (w-c-2) [idle, default, gemini-4-neon/high]",
        "   └─ audit (w-gc-3) [idle, default]",
        "solo (w-root-2) [idle, plan]",
      ].join("\n"),
    );
  });

  it("renders promoted orphans at root level and keeps closed workers visible", () => {
    const output = formatWorkerTree([
      makeWorker("w-closed", {
        name: "old",
        status: "closed",
        mode: "default",
      }),
      makeWorker("w-orphan", {
        name: "child",
        parent_worker_id: "w-closed",
        depth: 1,
        status: "idle",
        mode: "default",
      }),
      makeWorker("w-missing", {
        name: "stray",
        parent_worker_id: "w-gone",
        depth: 1,
        status: "idle",
        mode: "plan",
      }),
    ]);

    assert.equal(
      output,
      [
        "old (w-closed) [closed, default]",
        "child (w-orphan) [idle, default]",
        "stray (w-missing) [idle, plan]",
      ].join("\n"),
    );
  });

  it("formats parent cycles cleanly without throwing or omitting workers", () => {
    const output = formatWorkerTree([
      makeWorker("w-a", { name: "a", parent_worker_id: "w-b", depth: 1 }),
      makeWorker("w-b", { name: "b", parent_worker_id: "w-a", depth: 1 }),
    ]);

    assert.equal(output, ["a (w-a) [idle, default]", "└─ b (w-b) [idle, default]"].join("\n"));
  });
});
