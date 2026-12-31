import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { listProcessParents } from "../../src/daemon/worker-ancestry.ts";

// Generous, so that a loaded CI runner does not turn a slow listing into a failure.
const LIST_TIMEOUT_MS = 30_000;

describe("process listing for the worker check", () => {
  it("reports this process's parent without blocking the event loop", async () => {
    let turned = false;
    setImmediate(() => {
      turned = true;
    });
    const parents = await listProcessParents(LIST_TIMEOUT_MS);
    assert.equal(parents.get(process.pid), process.ppid);
    // A blocked loop lets the daemon close a pooled connection that is then reused.
    assert.ok(turned);
  });
});
