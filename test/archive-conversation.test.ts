import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ConversationArchiveWatcher,
  DEFAULT_ARCHIVE_POLL_INTERVAL_MS,
  fetchConversationArchived,
  resolveArchivePollIntervalMs,
} from "../src/archive-watcher.ts";
import { startDaemon } from "../src/daemon.ts";
import { daemonHttpRequest } from "../src/runtime.ts";
import type { CloseConversationResult, WorkerStatus } from "../src/types.ts";
import { createManager, delay, waitForStatus } from "./helpers/worker-test-utils.ts";

describe("fetchConversationArchived and resolveArchivePollIntervalMs", () => {
  it("resolves poll interval from explicit option, env var, or default", () => {
    assert.equal(resolveArchivePollIntervalMs(250, "9999"), 250);
    assert.equal(resolveArchivePollIntervalMs(0, "9999"), 0);
    assert.equal(resolveArchivePollIntervalMs(undefined, "1500"), 1500);
    assert.equal(resolveArchivePollIntervalMs(undefined, "0"), 0);
    assert.equal(
      resolveArchivePollIntervalMs(undefined, "invalid"),
      DEFAULT_ARCHIVE_POLL_INTERVAL_MS,
    );
    assert.equal(resolveArchivePollIntervalMs(-5, "-1"), DEFAULT_ARCHIVE_POLL_INTERVAL_MS);
    assert.equal(
      resolveArchivePollIntervalMs(undefined, undefined),
      DEFAULT_ARCHIVE_POLL_INTERVAL_MS,
    );
  });

  it("posts to ConversationService/GetConversation with Connect headers and returns archived boolean", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      seen.push({ url: String(input), init });
      return new Response(JSON.stringify({ id: "conv-1", annotations: { archived: true } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const archived = await fetchConversationArchived("conv-1", {
      lsAddress: "127.0.0.1:4321/",
      csrfToken: "tok-secret",
      fetchImpl: fetchMock,
    });
    assert.equal(archived, true);
    assert.equal(seen.length, 1);
    const req = seen[0];
    assert.ok(req);
    assert.equal(req.url, "http://127.0.0.1:4321/product.v1.ConversationService/GetConversation");
    assert.equal(req.init?.method, "POST");
    const headers = req.init?.headers as Record<string, string>;
    assert.equal(headers["Content-Type"], "application/json");
    assert.equal(headers["Connect-Protocol-Version"], "1");
    assert.equal(headers["x-antigravity-csrf-token"], "tok-secret");
    assert.equal(req.init?.body, JSON.stringify({ conversationId: "conv-1" }));

    const unarchived = await fetchConversationArchived("conv-2", {
      lsAddress: "http://127.0.0.1:4321",
      csrfToken: "tok-secret",
      fetchImpl: async () =>
        new Response(JSON.stringify({ id: "conv-2", annotations: { archived: false } }), {
          status: 200,
        }),
    });
    assert.equal(unarchived, false);
  });

  it("returns false safely on missing config, non-200 responses, invalid JSON, or network errors", async () => {
    assert.equal(
      await fetchConversationArchived("conv-1", {
        lsAddress: "",
        csrfToken: "tok",
        fetchImpl: async () => {
          throw new Error("should not call fetch");
        },
      }),
      false,
    );
    assert.equal(
      await fetchConversationArchived("conv-1", {
        lsAddress: "127.0.0.1:4321",
        csrfToken: "",
        fetchImpl: async () => {
          throw new Error("should not call fetch");
        },
      }),
      false,
    );
    assert.equal(
      await fetchConversationArchived("conv-1", {
        lsAddress: "127.0.0.1:4321",
        csrfToken: "tok",
        fetchImpl: async () => new Response("not found", { status: 404 }),
      }),
      false,
    );
    assert.equal(
      await fetchConversationArchived("conv-1", {
        lsAddress: "127.0.0.1:4321",
        csrfToken: "tok",
        fetchImpl: async () => new Response("error", { status: 500 }),
      }),
      false,
    );
    assert.equal(
      await fetchConversationArchived("conv-1", {
        lsAddress: "127.0.0.1:4321",
        csrfToken: "tok",
        fetchImpl: async () => new Response("{not-json", { status: 200 }),
      }),
      false,
    );
    assert.equal(
      await fetchConversationArchived("conv-1", {
        lsAddress: "127.0.0.1:4321",
        csrfToken: "tok",
        fetchImpl: async () => {
          throw new TypeError("fetch failed");
        },
      }),
      false,
    );
  });
});

describe("ConversationArchiveWatcher", () => {
  it("skips polling when env is missing or no conversations are tracked", async () => {
    let fetchCalls = 0;
    const fetchMock: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ annotations: { archived: true } }), { status: 200 });
    };

    const missingEnvWatcher = new ConversationArchiveWatcher({
      getConversationIds: () => ["conv-a"],
      onConversationArchived: () => {
        throw new Error("should not close");
      },
      getLsAddress: () => "",
      getCsrfToken: () => "tok",
      fetchImpl: fetchMock,
      intervalMs: 0,
    });
    assert.deepEqual(await missingEnvWatcher.checkOnce(), []);
    assert.equal(fetchCalls, 0);

    const emptyIdsWatcher = new ConversationArchiveWatcher({
      getConversationIds: () => [],
      onConversationArchived: () => {
        throw new Error("should not close");
      },
      getLsAddress: () => "127.0.0.1:4321",
      getCsrfToken: () => "tok",
      fetchImpl: fetchMock,
      intervalMs: 0,
    });
    assert.deepEqual(await emptyIdsWatcher.checkOnce(), []);
    assert.equal(fetchCalls, 0);
  });

  it("deduplicates IDs, closes only archived conversations, and tolerates per-conversation errors", async () => {
    const closed: string[] = [];
    const seenIds: string[] = [];
    const watcher = new ConversationArchiveWatcher({
      getConversationIds: () => [
        "conv-active",
        "conv-archived",
        "conv-archived",
        "conv-404",
        "conv-err",
      ],
      onConversationArchived: (id) => {
        closed.push(id);
      },
      getLsAddress: () => "127.0.0.1:4321",
      getCsrfToken: () => "tok",
      intervalMs: 0,
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { conversationId?: string };
        const id = body.conversationId ?? "";
        seenIds.push(id);
        if (id === "conv-archived") {
          return new Response(JSON.stringify({ annotations: { archived: true } }), { status: 200 });
        }
        if (id === "conv-404") {
          return new Response("not found", { status: 404 });
        }
        if (id === "conv-err") {
          throw new Error("network blip");
        }
        return new Response(JSON.stringify({ annotations: { archived: false } }), { status: 200 });
      },
    });

    const result = await watcher.checkOnce();
    assert.deepEqual(result, ["conv-archived"]);
    assert.deepEqual(closed, ["conv-archived"]);
    assert.deepEqual(seenIds, ["conv-active", "conv-archived", "conv-404", "conv-err"]);
  });
});

describe("WorkerManager.closeConversation", () => {
  it("closes and removes top-level and nested workers, cancels permissions and prompts, and leaves other conversations intact", async () => {
    const manager = await createManager();
    try {
      const archivedConv = "conv-archived";
      const activeConv = "conv-active";

      const parent = await manager.spawnWorker({
        conversation_id: archivedConv,
        name: "parent",
        prompt: "ready",
      });
      await waitForStatus(manager, parent.worker_id, "idle");

      const child = await manager.spawnWorker({
        conversation_id: archivedConv,
        parent_worker_id: parent.worker_id,
        name: "child",
        prompt: "[ASK_PERMISSION] need approval",
      });
      await waitForStatus(manager, child.worker_id, "needs_permission");

      const busy = await manager.spawnWorker({
        conversation_id: archivedConv,
        name: "busy",
        prompt: "[SLOW_TASK]",
      });
      await waitForStatus(manager, busy.worker_id, "running");

      const inboxWorker = await manager.spawnWorker({
        conversation_id: archivedConv,
        name: "messenger",
        prompt: "[POST_MAIN] done",
      });
      await waitForStatus(manager, inboxWorker.worker_id, "idle");

      const activeWorker = await manager.spawnWorker({
        conversation_id: activeConv,
        name: "keep-alive",
        prompt: "[POST_MAIN] still active",
      });
      await waitForStatus(manager, activeWorker.worker_id, "idle");

      // Record activeWorkerByConversation for archivedConv via pollEvents.
      const beforePoll = manager.pollEvents(parent.worker_id, 0, archivedConv);
      assert.equal(beforePoll.active_worker_id, parent.worker_id);
      assert.equal(beforePoll.workers.length, 4);
      assert.ok(beforePoll.main_messages.length >= 1);

      const statusEvents: Array<{ id: string; status: WorkerStatus }> = [];
      manager.on("worker_status", (id: string, status: WorkerStatus) => {
        statusEvents.push({ id, status });
      });

      const outcome = manager.closeConversation(archivedConv);
      assert.equal(outcome.conversation_id, archivedConv);
      assert.equal(outcome.closed_worker_ids.length, 4);
      assert.ok(outcome.closed_worker_ids.includes(parent.worker_id));
      assert.ok(outcome.closed_worker_ids.includes(child.worker_id));
      assert.ok(outcome.closed_worker_ids.includes(busy.worker_id));
      assert.ok(outcome.closed_worker_ids.includes(inboxWorker.worker_id));
      assert.ok(outcome.removed_messages >= 1);

      for (const id of outcome.closed_worker_ids) {
        assert.ok(
          statusEvents.some((ev) => ev.id === id && ev.status === "closed"),
          `expected closed status event for ${id}`,
        );
      }

      // Archived conversation state is completely gone.
      assert.deepEqual(manager.listWorkers(archivedConv, { strict: true }), []);
      const afterPoll = manager.pollEvents(undefined, 0, archivedConv);
      assert.deepEqual(afterPoll.workers, []);
      assert.equal(afterPoll.active_worker_id, null);
      assert.deepEqual(afterPoll.main_messages, []);
      assert.deepEqual(manager.getMainMessages(false, archivedConv), []);
      assert.deepEqual(manager.listTrackedConversationIds(), [activeConv]);

      const convSummaries = manager.listConversations();
      assert.deepEqual(
        convSummaries.map((c) => c.conversation_id),
        [activeConv],
      );

      // Active conversation worker and inbox message remain untouched.
      const remaining = manager.listWorkers(activeConv, { strict: true });
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0]?.worker_id, activeWorker.worker_id);
      assert.ok(manager.getMainMessages(false, activeConv).length >= 1);

      // Give any cancelled in-flight prompt a moment to settle and confirm worker is not resurrected.
      await delay(150);
      assert.deepEqual(manager.listWorkers(archivedConv, { strict: true }), []);
    } finally {
      await manager.shutdown();
    }
  });

  it("ignores empty conversation_id without removing unscoped workers", async () => {
    const manager = await createManager();
    try {
      const unscoped = await manager.spawnWorker({
        conversation_id: "",
        name: "unscoped",
        prompt: "ready",
      });
      await waitForStatus(manager, unscoped.worker_id, "idle");

      const outcome = manager.closeConversation("   ");
      assert.deepEqual(outcome, {
        conversation_id: "",
        closed_worker_ids: [],
        removed_messages: 0,
      });
      assert.equal(manager.listWorkers("", { strict: true }).length, 1);
    } finally {
      await manager.shutdown();
    }
  });
});

describe("daemon archive watcher and /conversations/close route", () => {
  it("validates /conversations/close and closes archived conversations via archiveWatcher", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tether-archive-"));
    const archivedSet = new Set<string>();
    const daemon = await startDaemon({
      runtimeDir,
      transport: "unix",
      acpCommand: process.execPath,
      acpArgs: [path.resolve("test/mock-acp-server.ts")],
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
