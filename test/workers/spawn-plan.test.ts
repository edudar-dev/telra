import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { planSpawn } from "../../src/workers/spawn-plan.ts";
import { DEFAULT_MAX_SPAWN_DEPTH, WorkerError } from "../../src/types.ts";
import type { WorkerRecord } from "../../src/workers/worker-record.ts";
import { WorkerRegistry } from "../../src/workers/worker-registry.ts";

const CONVERSATION = "conv-plan";

let root: string;
let parentDir: string;
let agentsDir: string;

before(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "telra-spawn-plan-")));
  parentDir = path.join(root, "parent");
  agentsDir = path.join(root, "agents");
  fs.mkdirSync(path.join(parentDir, "nested"), { recursive: true });
  fs.mkdirSync(agentsDir);
  fs.writeFileSync(path.join(agentsDir, "reviewer.md"), "---\nname: reviewer\n---\nReview.\n");
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** A registry holding one parent, with only the fields a spawn plan reads. */
function registryWithParent(overrides: Partial<WorkerRecord> = {}): WorkerRegistry {
  const registry = new WorkerRegistry();
  registry.add({
    workerId: "w-parent",
    conversationId: CONVERSATION,
    ancestorIds: ["w-root"],
    depth: 1,
    cwd: parentDir,
    sessionId: "s-parent",
    mode: "accept-edits",
    status: "idle",
    ...overrides,
  } as WorkerRecord);
  return registry;
}

function refusedWith(code: string): (err: unknown) => boolean {
  return (err) => err instanceof WorkerError && err.code === code;
}

describe("spawn plan", () => {
  it("plans a root worker in auto mode, in the requested directory", () => {
    const plan = planSpawn(
      { registry: new WorkerRegistry() },
      { conversation_id: ` ${CONVERSATION} `, prompt: "go", cwd: parentDir },
    );
    assert.deepEqual(plan, {
      conversationId: CONVERSATION,
      ancestorIds: [],
      depth: 0,
      cwd: parentDir,
      mode: "auto",
      role: null,
    });
  });

  it("runs a root worker in the daemon's directory when none is requested", () => {
    const plan = planSpawn({ registry: new WorkerRegistry() }, { prompt: "go" });
    assert.equal(plan.cwd, process.cwd());
  });

  it("loads the requested agent role and refuses an unknown one", () => {
    const limits = { registry: new WorkerRegistry(), agentsDir };
    const plan = planSpawn(limits, { prompt: "go", agent: "reviewer" });
    assert.equal(plan.role?.body, "Review.");
    assert.throws(
      () => planSpawn(limits, { prompt: "go", agent: "absent" }),
      refusedWith("AGENT_NOT_FOUND"),
    );
  });

  it("refuses a mode it does not know", () => {
    assert.throws(
      () => planSpawn({ registry: new WorkerRegistry() }, { prompt: "go", mode: "yolo" }),
      refusedWith("INVALID_INPUT"),
    );
  });

  it("gives a child its parent's conversation, ancestry, mode and directory", () => {
    const plan = planSpawn(
      { registry: registryWithParent() },
      { prompt: "go", parent_worker_id: "w-parent" },
    );
    assert.deepEqual(plan, {
      conversationId: CONVERSATION,
      parentWorkerId: "w-parent",
      ancestorIds: ["w-root", "w-parent"],
      depth: 2,
      cwd: parentDir,
      mode: "accept-edits",
      role: null,
    });
  });

  it("lets a child take a less permissive mode and a directory inside its parent's", () => {
    const plan = planSpawn(
      { registry: registryWithParent() },
      { prompt: "go", parent_worker_id: "w-parent", mode: "plan", cwd: "nested" },
    );
    assert.equal(plan.mode, "plan");
    assert.equal(plan.cwd, path.join(parentDir, "nested"));
  });

  it("refuses a parent that is missing, in another conversation or closed", () => {
    const child = { prompt: "go", parent_worker_id: "w-parent" };
    assert.throws(
      () => planSpawn({ registry: new WorkerRegistry() }, child),
      refusedWith("WORKER_NOT_FOUND"),
    );
    assert.throws(
      () => planSpawn({ registry: registryWithParent() }, { ...child, conversation_id: "other" }),
      refusedWith("WORKER_NOT_FOUND"),
    );
    assert.throws(
      () => planSpawn({ registry: registryWithParent({ status: "closed" }) }, child),
      refusedWith("WORKER_CLOSED"),
    );
  });

  it("limits how deep children go", () => {
    const child = { prompt: "go", parent_worker_id: "w-parent" };
    assert.throws(
      () => planSpawn({ registry: registryWithParent(), maxSpawnDepth: 1 }, child),
      refusedWith("MAX_SPAWN_DEPTH_EXCEEDED"),
    );
    // An invalid limit falls back to the default, which still allows the deepest level.
    const secondDeepest = registryWithParent({ depth: DEFAULT_MAX_SPAWN_DEPTH - 1 });
    const plan = planSpawn({ registry: secondDeepest, maxSpawnDepth: -1 }, child);
    assert.equal(plan.depth, DEFAULT_MAX_SPAWN_DEPTH);
    const deepest = registryWithParent({ depth: DEFAULT_MAX_SPAWN_DEPTH });
    assert.throws(
      () => planSpawn({ registry: deepest, maxSpawnDepth: -1 }, child),
      refusedWith("MAX_SPAWN_DEPTH_EXCEEDED"),
    );
  });

  it("refuses a child of a parent with no applied mode, or with a more permissive one", () => {
    const child = { prompt: "go", parent_worker_id: "w-parent" };
    assert.throws(
      () => planSpawn({ registry: registryWithParent({ mode: "" }) }, child),
      refusedWith("MODE_NOT_APPLIED"),
    );
    assert.throws(
      () => planSpawn({ registry: registryWithParent() }, { ...child, mode: "auto" }),
      refusedWith("MODE_ESCALATION_DENIED"),
    );
  });

  it("refuses a child directory outside its parent's", () => {
    assert.throws(
      () =>
        planSpawn(
          { registry: registryWithParent() },
          { prompt: "go", parent_worker_id: "w-parent", cwd: ".." },
        ),
      refusedWith("CWD_OUTSIDE_PARENT"),
    );
  });
});
