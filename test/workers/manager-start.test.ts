import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { LoopbackMcpServer } from "../../src/bus/loopback-mcp.ts";
import { createManager, waitForStatus } from "../helpers/worker-test-utils.ts";

const CONCURRENT_CALLERS = 3;

/** Records every loopback server that is started, without changing how it starts. */
function trackStartedServers(t: TestContext): LoopbackMcpServer[] {
  const servers: LoopbackMcpServer[] = [];
  const start = LoopbackMcpServer.prototype.start;
  t.mock.method(LoopbackMcpServer.prototype, "start", function (this: LoopbackMcpServer) {
    servers.push(this);
    return start.call(this);
  });
  return servers;
}

async function assertNotListening(server: LoopbackMcpServer): Promise<void> {
  await assert.rejects(fetch(server.url, { method: "POST" }));
}

describe("WorkerManager.start", () => {
  it("starts one loopback server for concurrent spawns on a cold manager", async (t) => {
    const servers = trackStartedServers(t);
    const manager = createManager();
    try {
      const spawned = await Promise.all(
        Array.from({ length: CONCURRENT_CALLERS }, (_, i) =>
          manager.spawnWorker({ conversation_id: "conv-cold", prompt: `task ${i}` }),
        ),
      );
      await Promise.all(spawned.map((w) => waitForStatus(manager, w.worker_id, "idle")));

      assert.equal(servers.length, 1);
      assert.equal(manager.loopbackMcpUrl, servers[0]?.url);
    } finally {
      await manager.shutdown();
    }
  });

  it("rejects every waiting caller when startup fails, then lets a later call retry", async (t) => {
    const failure = new Error("listen failed");
    const failingStart = t.mock.method(LoopbackMcpServer.prototype, "start", () =>
      Promise.reject(failure),
    );
    const manager = createManager();
    try {
      const outcomes = await Promise.allSettled(
        Array.from({ length: CONCURRENT_CALLERS }, () => manager.start()),
      );

      assert.deepEqual(
        outcomes,
        Array.from({ length: CONCURRENT_CALLERS }, () => ({
          status: "rejected",
          reason: failure,
        })),
      );
      assert.equal(failingStart.mock.callCount(), 1);
      assert.equal(manager.loopbackMcpUrl, null);

      failingStart.mock.restore();
      await manager.start();

      assert.ok(manager.loopbackMcpUrl);
    } finally {
      await manager.shutdown();
    }
  });

  it("closes the server of a startup still in flight at shutdown, and can start again", async (t) => {
    const servers = trackStartedServers(t);
    const manager = createManager();
    try {
      const starting = manager.start();
      await manager.shutdown();
      await starting;

      assert.equal(manager.loopbackMcpUrl, null);
      assert.ok(servers[0]);
      await assertNotListening(servers[0]);

      await manager.start();

      assert.equal(servers.length, 2);
      assert.equal(manager.loopbackMcpUrl, servers[1]?.url);
    } finally {
      await manager.shutdown();
    }
  });
});
