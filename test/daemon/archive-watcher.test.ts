import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ConversationArchiveWatcher,
  DEFAULT_ARCHIVE_POLL_INTERVAL_MS,
  fetchConversationArchived,
  normalizeLoopbackLsUrl,
  resolveArchivePollIntervalMs,
} from "../../src/daemon/archive-watcher.ts";
import { delay } from "../helpers/worker-test-utils.ts";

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
