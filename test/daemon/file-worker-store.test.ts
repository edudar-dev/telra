import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { FileWorkerStore } from "../../src/daemon/file-worker-store.ts";
import type { WorkerEvent } from "../../src/types.ts";

const event = (seq: number): WorkerEvent => ({ seq, ts: "t", type: "warning" });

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
