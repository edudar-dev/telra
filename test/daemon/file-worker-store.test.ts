import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { FileWorkerStore } from "../../src/daemon/file-worker-store.ts";
import type { WorkerEvent } from "../../src/types.ts";
import type { SavedWorker } from "../../src/workers/worker-store.ts";

const event = (seq: number): WorkerEvent => ({ seq, ts: "t", type: "warning" });

function savedWorker(workerId: string): SavedWorker {
  return {
    workerId,
    conversationId: "conv",
    ancestorIds: [],
    depth: 0,
    name: workerId,
    cwd: "/",
    sessionId: "sess-1",
    model: "",
    thoughtLevel: "",
    mode: "",
    status: "idle",
    inFlightPrompts: 0,
    nextSeq: 1,
    pendingPermissions: [],
    toolStates: [],
    modifiedFiles: [],
    assistantChunks: [],
    currentTurnText: "",
    peerQueue: [],
    warnings: [],
    createdAt: "t",
    updatedAt: "t",
  };
}

let dir = "";

function inWorkers(name: string): string {
  return path.join(dir, "workers", name);
}

describe("the worker files", () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-s-"));
  });
  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("skips files whose JSON is not what was saved", () => {
    const store = new FileWorkerStore(dir);
    store.saveWorker(savedWorker("w-1"));
    fs.writeFileSync(inWorkers("w-2.json"), '{"workerId":"w-2"}');
    fs.writeFileSync(inWorkers("w-3.json"), "null");
    store.saveWorker(savedWorker("w-4"));
    fs.writeFileSync(inWorkers("w-4.events.jsonl"), "{}\n");
    fs.writeFileSync(path.join(dir, "inbox.json"), "{}");

    const loaded = store.load();
    assert.deepEqual(
      loaded.workers.map(({ worker }) => worker.workerId),
      ["w-1"],
    );
    assert.deepEqual(loaded.inbox, { messages: [], deliveredIds: [] });
  });

  it("drops an event cut off by a crash", () => {
    const store = new FileWorkerStore(dir);
    store.saveWorker(savedWorker("w-1"));
    store.appendEvents("w-1", [event(1)]);
    fs.appendFileSync(inWorkers("w-1.events.jsonl"), '{"seq":2,"ts');

    assert.equal(store.load().workers[0]?.events.length, 1);
    store.appendEvents("w-1", [event(2)]);
    assert.equal(store.load().workers[0]?.events.length, 2);
  });

  it("removes what a crash left behind without its worker", () => {
    const store = new FileWorkerStore(dir);
    store.saveWorker(savedWorker("w-1"));
    store.appendEvents("w-1", [event(1)]);
    store.appendEvents("w-2", [event(1)]);
    fs.writeFileSync(inWorkers("w-3.json.tmp"), "{");

    store.load();
    assert.deepEqual(fs.readdirSync(inWorkers("")).sort(), ["w-1.events.jsonl", "w-1.json"]);
  });

  it("removes a partly written append, so that retrying it stays readable", () => {
    const store = new FileWorkerStore(dir);
    store.appendEvents("w-1", [event(1)]);
    const append = fs.appendFileSync;
    const failing = mock.method(fs, "appendFileSync", (file: string, lines: string) => {
      append(file, lines.slice(0, lines.length / 2));
      throw new Error("ENOSPC");
    });
    assert.throws(() => store.appendEvents("w-1", [event(2)]), /ENOSPC/);
    failing.mock.restore();
    store.appendEvents("w-1", [event(2)]);

    const lines = fs.readFileSync(inWorkers("w-1.events.jsonl"), "utf8").trim().split("\n");
    assert.deepEqual(
      lines.map((line) => (JSON.parse(line) as WorkerEvent).seq),
      [1, 2],
    );
  });
});
