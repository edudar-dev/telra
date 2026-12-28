import { execFile } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ConversationArchiveWatcher,
  DEFAULT_ARCHIVE_POLL_INTERVAL_MS,
  fetchConversationArchived,
  normalizeLoopbackLsUrl,
  resolveArchivePollIntervalMs,
} from "../src/archive-watcher.ts";
import { startDaemon } from "../src/daemon.ts";
import { daemonHttpRequest, syncLsConnectionFromEnv } from "../src/runtime.ts";
import type { CloseConversationResult, WorkerStatus, WorkerSummary } from "../src/types.ts";
import { createManager, delay, runCtl, waitForStatus } from "./helpers/worker-test-utils.ts";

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

  it("suppresses overlapping checkOnce calls while a poll is already in flight", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let fetchCalls = 0;
    const closed: string[] = [];

    const watcher = new ConversationArchiveWatcher({
      getConversationIds: () => ["conv-1"],
      onConversationArchived: (id) => {
        closed.push(id);
      },
      getLsAddress: () => "127.0.0.1:4321",
      getCsrfToken: () => "tok",
      intervalMs: 0,
      fetchImpl: async () => {
        fetchCalls += 1;
        await firstGate;
        return new Response(JSON.stringify({ annotations: { archived: true } }), { status: 200 });
      },
    });

    const first = watcher.checkOnce();
    const overlapping = await watcher.checkOnce();
    assert.deepEqual(overlapping, []);
    assert.equal(fetchCalls, 1);

    releaseFirst();
    assert.deepEqual(await first, ["conv-1"]);
    assert.deepEqual(closed, ["conv-1"]);
  });

  it("stops an in-progress checkOnce before closing remaining conversations", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const closed: string[] = [];
    const seenIds: string[] = [];

    const watcher = new ConversationArchiveWatcher({
      getConversationIds: () => ["conv-1", "conv-2"],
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
        if (id === "conv-1") {
          await firstGate;
        }
        return new Response(JSON.stringify({ annotations: { archived: true } }), { status: 200 });
      },
    });

    const pending = watcher.checkOnce();
    await delay(10);
    watcher.stop();
    releaseFirst();

    assert.deepEqual(await pending, []);
    assert.deepEqual(closed, []);
    assert.deepEqual(seenIds, ["conv-1"]);
  });

  it("isolates errors thrown by onConversationArchived so subsequent conversations still close", async () => {
    const closed: string[] = [];
    const watcher = new ConversationArchiveWatcher({
      getConversationIds: () => ["conv-throw", "conv-ok"],
      onConversationArchived: (id) => {
        if (id === "conv-throw") {
          throw new Error("boom");
        }
        closed.push(id);
      },
      getLsAddress: () => "127.0.0.1:4321",
      getCsrfToken: () => "tok",
      intervalMs: 0,
      fetchImpl: async () =>
        new Response(JSON.stringify({ annotations: { archived: true } }), { status: 200 }),
    });

    assert.deepEqual(await watcher.checkOnce(), ["conv-ok"]);
    assert.deepEqual(closed, ["conv-ok"]);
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

  it("purges all conversation state before emitting closed status so waitForEvent(all_idle) does not falsely resolve", async () => {
    const manager = await createManager();
    try {
      const conv = "conv-teardown-order";
      const running = await manager.spawnWorker({
        conversation_id: conv,
        name: "running-w",
        prompt: "[SLOW_TASK]",
      });
      await waitForStatus(manager, running.worker_id, "running");

      const idle = await manager.spawnWorker({
        conversation_id: conv,
        name: "idle-w",
        prompt: "[POST_MAIN] hello",
      });
      await waitForStatus(manager, idle.worker_id, "idle");

      const observedDuringListener: Array<{
        workerId: string;
        remainingWorkers: number;
        remainingInbox: number;
        unreadMain: number;
      }> = [];
      manager.on("worker_status", (id: string, status: WorkerStatus, summary: WorkerSummary) => {
        if (status === "closed" && summary.conversation_id === conv) {
          observedDuringListener.push({
            workerId: id,
            remainingWorkers: manager.listWorkers(conv, { strict: true }).length,
            remainingInbox: manager.getMainMessages(false, conv).length,
            unreadMain: summary.unread_main_messages,
          });
        }
      });

      const waitPromise = manager.waitForEvent({
        conversationId: conv,
        mode: "all_idle",
        timeoutSec: 0.2,
      });
      // Drain existing inbox message first so waitForEvent blocks until status changes.
      manager.getMainMessages(true, conv);
      const waitBlocked = manager.waitForEvent({
        conversationId: conv,
        mode: "all_idle",
        timeoutSec: 0.2,
      });

      manager.closeConversation(conv);

      assert.equal(observedDuringListener.length, 2);
      for (const obs of observedDuringListener) {
        assert.equal(obs.remainingWorkers, 0);
        assert.equal(obs.remainingInbox, 0);
        assert.equal(obs.unreadMain, 0);
      }

      const [firstWait, secondWait] = await Promise.all([waitPromise, waitBlocked]);
      assert.notEqual(firstWait.reason, "all_idle");
      assert.equal(secondWait.reason, "timeout");
      assert.deepEqual(secondWait.workers, []);
    } finally {
      await manager.shutdown();
    }
  });

  it("aborts spawnWorker with WORKER_CLOSED when conversation closes during config or child session setup", async () => {
    const manager = await createManager();
    try {
      const acp = (
        manager as unknown as {
          acp: {
            setConfigOption: (params: {
              sessionId: string;
              configId: string;
              value: string;
            }) => Promise<unknown>;
            newSession: (params: {
              cwd: string;
              mcpServers?: unknown[];
            }) => Promise<{ sessionId: string }>;
            prompt: (params: { sessionId: string; text: string }) => Promise<unknown>;
          };
        }
      ).acp;

      const origSetConfig = acp.setConfigOption.bind(acp);
      const origPrompt = acp.prompt.bind(acp);
      const origNewSession = acp.newSession.bind(acp);

      let promptCallsDuringConfigClose = 0;
      const convConfigRace = "conv-config-race";
      acp.setConfigOption = async (params) => {
        const res = await origSetConfig(params);
        manager.closeConversation(convConfigRace);
        return res;
      };
      acp.prompt = async (params) => {
        promptCallsDuringConfigClose += 1;
        return origPrompt(params);
      };

      await assert.rejects(
        () =>
          manager.spawnWorker({
            conversation_id: convConfigRace,
            name: "racy-config-worker",
            model: "gemini-4-neon",
            prompt: "should never start",
          }),
        (err: unknown) =>
          Boolean(
            err &&
              typeof err === "object" &&
              "code" in err &&
              (err as { code?: string }).code === "WORKER_CLOSED",
          ),
      );
      assert.equal(promptCallsDuringConfigClose, 0);
      assert.deepEqual(manager.listWorkers(convConfigRace, { strict: true }), []);

      // Restore config/prompt for child session/new race test.
      acp.setConfigOption = origSetConfig;
      acp.prompt = origPrompt;

      const convChildRace = "conv-child-race";
      const parent = await manager.spawnWorker({
        conversation_id: convChildRace,
        name: "parent-w",
        prompt: "ready",
      });
      await waitForStatus(manager, parent.worker_id, "idle");

      let childPromptCalls = 0;
      acp.newSession = async (params) => {
        const res = await origNewSession(params);
        manager.closeConversation(convChildRace);
        return res;
      };
      acp.prompt = async (params) => {
        childPromptCalls += 1;
        return origPrompt(params);
      };

      await assert.rejects(
        () =>
          manager.spawnWorker({
            conversation_id: convChildRace,
            parent_worker_id: parent.worker_id,
            name: "child-w",
            prompt: "should never start",
          }),
        (err: unknown) =>
          Boolean(
            err &&
              typeof err === "object" &&
              "code" in err &&
              (err as { code?: string }).code === "WORKER_CLOSED",
          ),
      );
      assert.equal(childPromptCalls, 0);
      assert.deepEqual(manager.listWorkers(convChildRace, { strict: true }), []);
    } finally {
      await manager.shutdown();
    }
  });
});

describe("daemon archive watcher and /conversations/close route", () => {
  it("validates /conversations/close and closes archived conversations via archiveWatcher", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-archive-"));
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

  it("normalizes valid loopback LS origins and rejects non-loopback or malformed URLs", () => {
    assert.equal(normalizeLoopbackLsUrl("127.0.0.1:4321"), "http://127.0.0.1:4321");
    assert.equal(normalizeLoopbackLsUrl("127.0.0.1:4321/"), "http://127.0.0.1:4321");
    assert.equal(normalizeLoopbackLsUrl("http://127.0.0.1:4321/"), "http://127.0.0.1:4321");
    assert.equal(normalizeLoopbackLsUrl("https://localhost:4321"), "https://localhost:4321");
    assert.equal(normalizeLoopbackLsUrl("[::1]:4321"), "http://[::1]:4321");
    assert.equal(normalizeLoopbackLsUrl("http://[::1]:4321/"), "http://[::1]:4321");

    assert.equal(normalizeLoopbackLsUrl(""), null);
    assert.equal(normalizeLoopbackLsUrl("evil.example:4321"), null);
    assert.equal(normalizeLoopbackLsUrl("http://127.0.0.1.evil.example:4321"), null);
    assert.equal(normalizeLoopbackLsUrl("http://user:pass@127.0.0.1:4321"), null);
    assert.equal(normalizeLoopbackLsUrl("ftp://127.0.0.1:4321"), null);
    assert.equal(normalizeLoopbackLsUrl("http://127.0.0.1:4321/extra"), null);
    assert.equal(normalizeLoopbackLsUrl("http://127.0.0.1:4321?foo=bar"), null);
    assert.equal(normalizeLoopbackLsUrl("http://127.0.0.1:4321#frag"), null);
  });

  it("emits one-time diagnostics, ignores per-conversation 404s, and recovers on updateConnection", async () => {
    const diagnostics: string[] = [];
    const closed: string[] = [];
    let mode: "auth_fail" | "not_found" | "ok" = "auth_fail";
    let lsAddr = "";
    let csrf = "";

    const watcher = new ConversationArchiveWatcher({
      getConversationIds: () => ["conv-1"],
      onConversationArchived: (id) => {
        closed.push(id);
      },
      getLsAddress: () => lsAddr,
      getCsrfToken: () => csrf,
      intervalMs: 60_000,
      onDiagnostic: (msg) => diagnostics.push(msg),
      fetchImpl: async () => {
        if (mode === "auth_fail") {
          return new Response("unauthorized", { status: 401 });
        }
        if (mode === "not_found") {
          return new Response("missing", { status: 404 });
        }
        return new Response(JSON.stringify({ annotations: { archived: true } }), { status: 200 });
      },
    });

    // Missing credentials logs once across repeated polls.
    assert.equal(watcher.getStatus().state, "waiting_for_credentials");
    await watcher.checkOnce();
    await watcher.checkOnce();
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0] ?? "", /ANTIGRAVITY_LS_ADDRESS/);

    // Non-loopback URL is rejected without sending credentials.
    assert.equal(watcher.updateConnection("https://evil.example:4321", "tok-secret"), false);
    lsAddr = "https://evil.example:4321";
    csrf = "tok-secret";
    assert.equal(watcher.getStatus().state, "error");
    await watcher.checkOnce();
    await watcher.checkOnce();
    assert.equal(diagnostics.length, 2);
    assert.match(diagnostics[1] ?? "", /non-loopback/i);
    assert.ok(!diagnostics.join("\n").includes("tok-secret"));

    // Valid loopback credentials clear previous error and report 401 once.
    assert.equal(watcher.updateConnection("127.0.0.1:4321", "tok-stale"), true);
    assert.equal(watcher.getStatus().state, "active");
    await watcher.checkOnce();
    await watcher.checkOnce();
    assert.equal(watcher.getStatus().state, "error");
    assert.equal(diagnostics.length, 3);
    assert.match(diagnostics[2] ?? "", /401/);

    // Refreshed token clears error; per-conversation 404 does not mark watcher as errored.
    mode = "not_found";
    assert.equal(watcher.updateConnection("127.0.0.1:4322", "tok-fresh"), true);
    await watcher.checkOnce();
    assert.equal(watcher.getStatus().state, "active");
    assert.equal(watcher.getStatus().last_error, null);
    assert.equal(diagnostics.length, 3);
    assert.deepEqual(closed, []);

    // Once archived response arrives, worker closes and last_success_at is populated.
    mode = "ok";
    const archived = await watcher.checkOnce();
    assert.deepEqual(archived, ["conv-1"]);
    assert.deepEqual(closed, ["conv-1"]);
    assert.equal(watcher.getStatus().state, "active");
    assert.ok(watcher.getStatus().last_success_at);
  });

  it("syncs LS credentials into a daemon started without env vars via HTTP, telra-ctl, and hook", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-archive-sync-"));
    const archivedSet = new Set<string>(["conv-archived"]);
    const seenAuth: string[] = [];
    const seenUrls: string[] = [];
    const daemon = await startDaemon({
      runtimeDir,
      transport: "unix",
      acpCommand: process.execPath,
      acpArgs: [path.resolve("test/mock-acp-server.ts")],
      sandbox: false,
      enableLoopbackMcp: true,
      archivePollIntervalMs: 60_000,
      lsAddress: "",
      csrfToken: "",
      archiveFetch: async (input, init) => {
        seenUrls.push(String(input));
        const headers = init?.headers as Record<string, string>;
        seenAuth.push(headers["x-antigravity-csrf-token"] ?? "");
        const body = JSON.parse(String(init?.body ?? "{}")) as { conversationId?: string };
        const id = body.conversationId ?? "";
        return new Response(
          JSON.stringify({ id, annotations: { archived: archivedSet.has(id) } }),
          { status: 200 },
        );
      },
    });
    try {
      const wArchived = await daemon.manager.spawnWorker({
        conversation_id: "conv-archived",
        name: "archived-w",
        prompt: "ready",
      });
      const wActive = await daemon.manager.spawnWorker({
        conversation_id: "conv-active",
        name: "active-w",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(daemon.manager, wArchived.worker_id, "idle"),
        waitForStatus(daemon.manager, wActive.worker_id, "idle"),
      ]);

      // Initially waiting_for_credentials, no token exposed on /health.
      const initialHealth = await daemonHttpRequest<{
        archive_watcher: {
          state: string;
          has_ls_address: boolean;
          has_csrf_token: boolean;
          ls_address: string | null;
        };
      }>(daemon.info, "GET", "/health");
      assert.equal(initialHealth.status, 200);
      assert.equal(initialHealth.data.archive_watcher.state, "waiting_for_credentials");
      assert.equal(initialHealth.data.archive_watcher.has_ls_address, false);
      assert.equal(initialHealth.data.archive_watcher.has_csrf_token, false);
      assert.equal(initialHealth.data.archive_watcher.ls_address, null);

      // Validation rejects missing fields and non-loopback origins.
      const missingRes = await daemonHttpRequest(daemon.info, "POST", "/archive-watcher/config", {
        ls_address: "127.0.0.1:4321",
      });
      assert.equal(missingRes.status, 400);
      const nonLoopbackRes = await daemonHttpRequest(
        daemon.info,
        "POST",
        "/archive-watcher/config",
        { ls_address: "https://evil.example:4321", csrf_token: "tok-bad" },
      );
      assert.equal(nonLoopbackRes.status, 400);

      // syncLsConnectionFromEnv returns false silently when env vars are unset.
      assert.equal(await syncLsConnectionFromEnv(daemon.info, { env: {} }), false);

      // Syncing via POST /archive-watcher/config updates credentials and triggers catch-up cleanup.
      const secret1 = "tok-sync-secret-1";
      const syncOk = await syncLsConnectionFromEnv(daemon.info, {
        env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5111", ANTIGRAVITY_CSRF_TOKEN: secret1 },
      });
      assert.equal(syncOk, true);

      const deadline = Date.now() + 2_000;
      while (
        daemon.manager.listWorkers("conv-archived", { strict: true }).length > 0 &&
        Date.now() < deadline
      ) {
        await delay(20);
      }
      assert.deepEqual(daemon.manager.listWorkers("conv-archived", { strict: true }), []);
      assert.equal(daemon.manager.listWorkers("conv-active", { strict: true }).length, 1);
      assert.ok(seenUrls.some((u) => u.startsWith("http://127.0.0.1:5111/")));
      assert.ok(seenAuth.includes(secret1));

      const afterSyncHealth = await daemonHttpRequest<{
        archive_watcher: { state: string; ls_address: string | null };
      }>(daemon.info, "GET", "/health");
      assert.equal(afterSyncHealth.data.archive_watcher.state, "active");
      assert.equal(afterSyncHealth.data.archive_watcher.ls_address, "http://127.0.0.1:5111");
      assert.ok(!JSON.stringify(afterSyncHealth.data).includes(secret1));

      // telra-ctl status refreshes credentials after a simulated LS restart.
      const secret2 = "tok-ctl-secret-2";
      const ctlRes = await runCtl(runtimeDir, ["status"], {
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5222",
        ANTIGRAVITY_CSRF_TOKEN: secret2,
      });
      assert.equal(ctlRes.code, 0);
      assert.ok(!ctlRes.stdout.includes(secret2));
      const ctlHealth = JSON.parse(ctlRes.stdout) as {
        archive_watcher: { state: string; ls_address: string | null };
      };
      assert.equal(ctlHealth.archive_watcher.state, "active");
      assert.equal(ctlHealth.archive_watcher.ls_address, "http://127.0.0.1:5222");

      // PreToolUse hook refreshes credentials for telra_workers calls without failing or leaking tokens.
      const secret3 = "tok-hook-secret-3";
      const hookPayload = JSON.stringify({
        conversationId: "conv-active",
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "telra_workers",
            ToolName: "list_workers",
            Arguments: { conversation_id: "conv-active" },
          },
        },
      });
      const hookProc = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [path.resolve("src/hook.ts")],
          {
            env: {
              ...process.env,
              TELRA_RUNTIME_DIR: runtimeDir,
              ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5333",
              ANTIGRAVITY_CSRF_TOKEN: secret3,
            },
          },
          (err, stdout, stderr) => {
            if (err) reject(err);
            else resolve({ stdout, stderr });
          },
        );
        child.stdin?.end(hookPayload);
      });
      assert.deepEqual(JSON.parse(hookProc.stdout), {});
      assert.ok(!hookProc.stdout.includes(secret3));
      assert.ok(!hookProc.stderr.includes(secret3));

      const afterHookHealth = await daemonHttpRequest<{
        archive_watcher: { state: string; ls_address: string | null };
      }>(daemon.info, "GET", "/health");
      assert.equal(afterHookHealth.data.archive_watcher.ls_address, "http://127.0.0.1:5333");

      // Unrelated MCP tool calls do not push credentials via hook.
      const unrelatedPayload = JSON.stringify({
        conversationId: "conv-active",
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "other_server",
            ToolName: "list_workers",
            Arguments: {},
          },
        },
      });
      await new Promise<{ stdout: string }>((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [path.resolve("src/hook.ts")],
          {
            env: {
              ...process.env,
              TELRA_RUNTIME_DIR: runtimeDir,
              ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5444",
              ANTIGRAVITY_CSRF_TOKEN: "tok-ignored",
            },
          },
          (err, stdout) => {
            if (err) reject(err);
            else resolve({ stdout });
          },
        );
        child.stdin?.end(unrelatedPayload);
      });
      const afterUnrelatedHealth = await daemonHttpRequest<{
        archive_watcher: { ls_address: string | null };
      }>(daemon.info, "GET", "/health");
      assert.equal(afterUnrelatedHealth.data.archive_watcher.ls_address, "http://127.0.0.1:5333");
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("does not trigger catch-up polling or flip status from disabled when archivePollIntervalMs is 0", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-archive-disabled-"));
    let fetchCalls = 0;
    const daemon = await startDaemon({
      runtimeDir,
      transport: "unix",
      acpCommand: process.execPath,
      acpArgs: [path.resolve("test/mock-acp-server.ts")],
      sandbox: false,
      enableLoopbackMcp: true,
      archivePollIntervalMs: 0,
      lsAddress: "",
      csrfToken: "",
      archiveFetch: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ annotations: { archived: true } }), { status: 200 });
      },
    });
    try {
      const worker = await daemon.manager.spawnWorker({
        conversation_id: "conv-disabled",
        name: "disabled-w",
        prompt: "ready",
      });
      await waitForStatus(daemon.manager, worker.worker_id, "idle");

      const res = await daemonHttpRequest<{
        ok: boolean;
        updated: boolean;
        archive_watcher: { state: string };
      }>(daemon.info, "POST", "/archive-watcher/config", {
        ls_address: "127.0.0.1:5555",
        csrf_token: "tok-disabled",
      });
      assert.equal(res.status, 200);
      assert.equal(res.data.updated, true);
      assert.equal(res.data.archive_watcher.state, "disabled");

      await delay(50);
      assert.equal(fetchCalls, 0);
      assert.equal(daemon.manager.listWorkers("conv-disabled", { strict: true }).length, 1);

      // Even after an explicit checkOnce(), status remains "disabled".
      await daemon.archiveWatcher.checkOnce();
      assert.equal(daemon.archiveWatcher.getStatus().state, "disabled");
      const health = await daemonHttpRequest<{ archive_watcher: { state: string } }>(
        daemon.info,
        "GET",
        "/health",
      );
      assert.equal(health.data.archive_watcher.state, "disabled");
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("drops stale in-flight poll results and runs a follow-up check when credentials change mid-poll", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const diagnostics: string[] = [];
    const closed: string[] = [];
    const seenTokens: string[] = [];

    const watcher = new ConversationArchiveWatcher({
      getConversationIds: () => ["conv-1", "conv-2"],
      onConversationArchived: (id) => {
        closed.push(id);
      },
      getLsAddress: () => "127.0.0.1:4321",
      getCsrfToken: () => "tok-old",
      intervalMs: 60_000,
      onDiagnostic: (msg) => diagnostics.push(msg),
      fetchImpl: async (_input, init) => {
        const headers = init?.headers as Record<string, string>;
        const token = headers["x-antigravity-csrf-token"] ?? "";
        seenTokens.push(token);
        if (token === "tok-old") {
          await firstGate;
          return new Response("unauthorized", { status: 401 });
        }
        return new Response(JSON.stringify({ annotations: { archived: true } }), { status: 200 });
      },
    });

    const firstPoll = watcher.checkOnce();
    await delay(10);

    // Refresh credentials while the stale poll is still blocked.
    assert.equal(watcher.updateConnection("127.0.0.1:4322", "tok-new"), true);
    releaseFirst();
    await firstPoll;

    // Wait briefly for the queued follow-up checkOnce() to finish.
    const deadline = Date.now() + 1_000;
    while (closed.length < 2 && Date.now() < deadline) {
      await delay(10);
    }

    // Stale 401 must not have emitted a diagnostic or overwritten status; both archived conversations close on fresh creds.
    assert.deepEqual(diagnostics, []);
    assert.equal(watcher.getStatus().state, "active");
    assert.equal(watcher.getStatus().last_error, null);
    assert.deepEqual(closed, ["conv-1", "conv-2"]);
    assert.equal(seenTokens.filter((t) => t === "tok-old").length, 1);
  });

  it("keeps diagnostic deduplication and error state across cycles when one conversation succeeds and another fails", async () => {
    const diagnostics: string[] = [];
    const watcher = new ConversationArchiveWatcher({
      getConversationIds: () => ["conv-fail", "conv-ok"],
      onConversationArchived: () => {
        throw new Error("should not close");
      },
      getLsAddress: () => "127.0.0.1:4321",
      getCsrfToken: () => "tok-ok",
      intervalMs: 60_000,
      onDiagnostic: (msg) => diagnostics.push(msg),
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { conversationId?: string };
        if (body.conversationId === "conv-fail") {
          return new Response("server error", { status: 500 });
        }
        return new Response(JSON.stringify({ annotations: { archived: false } }), { status: 200 });
      },
    });

    await watcher.checkOnce();
    await watcher.checkOnce();

    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0] ?? "", /500/);
    const status = watcher.getStatus();
    assert.equal(status.state, "error");
    assert.match(status.last_error ?? "", /500/);
    assert.ok(status.last_success_at);
  });
});
