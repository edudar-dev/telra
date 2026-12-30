import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { daemonHttpRequest } from "../../src/daemon/daemon-client.ts";
import { startDaemon } from "../../src/daemon.ts";
import type { CloseConversationResult } from "../../src/types.ts";
import { waitForStatus } from "../helpers/worker-test-utils.ts";

describe("daemon archive watcher and /conversations/close route", () => {
  it("validates /conversations/close and closes archived conversations via archiveWatcher", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-archive-"));
    const archivedSet = new Set<string>();
    const daemon = await startDaemon({
      runtimeDir,
      acpCommand: process.execPath,
      acpArgs: [path.resolve("test/helpers/mock-acp-server.ts")],
      sandbox: false,
      enableLoopbackMcp: true,
      archivePollIntervalMs: 0,
      lsAddress: "127.0.0.1:4321",
      csrfToken: "tok-test",
      archiveFetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { conversationId?: string };
        const id = body.conversationId ?? "";
        return new Response(
          JSON.stringify({ id, annotations: { archived: archivedSet.has(id) } }),
          { status: 200 },
        );
      },
    });
    try {
      const badRes = await daemonHttpRequest(daemon.info, "POST", "/conversations/close", {
        conversation_id: "   ",
      });
      assert.equal(badRes.status, 400);

      const convAuto = "conv-auto-archive";
      const convRoute = "conv-route-close";
      const convKeep = "conv-keep";

      const wAuto = await daemon.manager.spawnWorker({
        conversation_id: convAuto,
        name: "auto-w",
        prompt: "ready",
      });
      const wRoute = await daemon.manager.spawnWorker({
        conversation_id: convRoute,
        name: "route-w",
        prompt: "ready",
      });
      const wKeep = await daemon.manager.spawnWorker({
        conversation_id: convKeep,
        name: "keep-w",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(daemon.manager, wAuto.worker_id, "idle"),
        waitForStatus(daemon.manager, wRoute.worker_id, "idle"),
        waitForStatus(daemon.manager, wKeep.worker_id, "idle"),
      ]);

      // Nothing archived yet: checkOnce leaves all workers alive.
      assert.deepEqual(await daemon.archiveWatcher.checkOnce(), []);
      assert.equal(daemon.manager.listConversations().length, 3);

      // Archive convAuto: watcher closes and removes it.
      archivedSet.add(convAuto);
      assert.deepEqual(await daemon.archiveWatcher.checkOnce(), [convAuto]);
      assert.deepEqual(daemon.manager.listWorkers(convAuto, { strict: true }), []);

      // Close convRoute via HTTP route.
      const closeRes = await daemonHttpRequest<CloseConversationResult>(
        daemon.info,
        "POST",
        "/conversations/close",
        { conversation_id: convRoute },
      );
      assert.equal(closeRes.status, 200);
      assert.equal(closeRes.data.conversation_id, convRoute);
      assert.deepEqual(closeRes.data.closed_worker_ids, [wRoute.worker_id]);
      assert.deepEqual(daemon.manager.listWorkers(convRoute, { strict: true }), []);

      // convKeep remains intact.
      assert.deepEqual(
        daemon.manager.listConversations().map((c) => c.conversation_id),
        [convKeep],
      );
      assert.equal(daemon.manager.listWorkers(convKeep, { strict: true }).length, 1);
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
