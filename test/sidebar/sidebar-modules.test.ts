import assert from "node:assert/strict";
import { describe, it } from "node:test";

async function loadUiModule<T>(name: string): Promise<T> {
  const url = new URL(`../../ui/scripts/${name}.js`, import.meta.url).href;
  return (await import(url)) as T;
}

describe("ui/scripts/stream/markdown.js", () => {
  it("parses file refs, builds file:// URLs, and renders markdown safely", async () => {
    const md = await loadUiModule<{
      parseFileRef: (
        raw: string,
        baseCwd?: string,
      ) => {
        fullPath: string;
        href: string;
        basename: string;
        ext: string;
        lineSuffix: string;
      } | null;
      toFileHref: (rawPath: string, lineSuffix?: string) => string;
      renderMarkdown: (src: string, cwd?: string) => string;
    }>("stream/markdown");

    assert.deepEqual(md.parseFileRef("src/mcp-server.ts:42", "/workspace/telra"), {
      fullPath: "/workspace/telra/src/mcp-server.ts:42",
      href: "file:///workspace/telra/src/mcp-server.ts#L42",
      basename: "mcp-server.ts",
      ext: "ts",
      lineSuffix: "42",
    });
    assert.equal(md.parseFileRef("foo.bar()"), null);
    assert.equal(md.parseFileRef("https://example.com/a.ts"), null);

    assert.equal(
      md.toFileHref("/workspace/telra/src/mcp-server.ts", "42"),
      "file:///workspace/telra/src/mcp-server.ts#L42",
    );
    assert.equal(md.toFileHref("C:\\repo\\app.ts"), "file:///C:/repo/app.ts");

    const rendered = md.renderMarkdown("Check **bold** and `src/types.ts:10` and `12ms`.", "/repo");
    assert.match(rendered, /<strong>bold<\/strong>/);
    assert.match(rendered, /href="file:\/\/\/repo\/src\/types\.ts#L10"/);
    assert.match(rendered, /<code>12ms<\/code>/);
  });
});

describe("ui/scripts/composer/mentions.js", () => {
  it("parses leading @mentions and builds active mention candidates", async () => {
    const mentions = await loadUiModule<{
      parseLeadingMention: (
        text: string,
        workers: Array<{ worker_id: string; name?: string; status: string }>,
      ) => {
        kind: string;
        target: string;
        label?: string;
        body: string;
        worker?: { worker_id: string };
        candidates?: Array<{ worker_id: string }>;
      } | null;
      getMentionCandidates: (
        query: string,
        workers: Array<{ worker_id: string; name?: string; status: string }>,
        activeWorkerId?: string | null,
      ) => Array<{ name: string; id: string; status: string; insertToken: string }>;
    }>("composer/mentions");

    const workers = [
      { worker_id: "w-1", name: "implementer", status: "running" },
      { worker_id: "w-2", name: "reviewer", status: "idle" },
      { worker_id: "w-3", name: "dup", status: "idle" },
      { worker_id: "w-4", name: "dup", status: "idle" },
      { worker_id: "w-5", name: "archived", status: "closed" },
    ];

    assert.equal(mentions.parseLeadingMention("plain text", workers), null);
    assert.deepEqual(mentions.parseLeadingMention("@main hello", workers), {
      kind: "main",
      target: "main",
      label: "main",
      body: "hello",
    });

    const single = mentions.parseLeadingMention("@reviewer check this", workers);
    assert.equal(single?.kind, "worker");
    assert.equal(single?.worker?.worker_id, "w-2");
    assert.equal(single?.body, "check this");

    const ambig = mentions.parseLeadingMention("@dup test", workers);
    assert.equal(ambig?.kind, "ambiguous");
    assert.equal(ambig?.candidates?.length, 2);

    // Closed workers are not matched as active mention targets
    assert.equal(mentions.parseLeadingMention("@archived ping", workers), null);

    const allCandidates = mentions.getMentionCandidates("", workers, "w-1");
    assert.ok(allCandidates.some((c) => c.insertToken === "main"));
    assert.ok(allCandidates.some((c) => c.insertToken === "reviewer"));
    // Duplicate worker names fall back to worker_id insertToken
    assert.ok(allCandidates.some((c) => c.insertToken === "w-3"));
    assert.ok(allCandidates.some((c) => c.insertToken === "w-4"));
    // Active worker and closed worker are excluded from candidates
    assert.ok(!allCandidates.some((c) => c.id === "w-1"));
    assert.ok(!allCandidates.some((c) => c.id === "w-5"));
  });
});

describe("ui/scripts/core/state.js", () => {
  it("deduplicates merged events by seq, updates user_steer status, and excludes closed workers", async () => {
    const mod = await loadUiModule<{
      state: {
        workers: Array<{ worker_id: string; status: string }>;
        eventsByWorker: Map<string, Array<{ seq: number; type: string; status?: string }>>;
        cursorByWorker: Map<string, number>;
      };
      applyWorkerEvents: (
        eventsByWorker: Map<string, Array<{ seq: number; type: string; status?: string }>>,
        cursorByWorker: Map<string, number>,
        targetId: string,
        events: Array<{ seq: number; type: string; status?: string; target_seq?: number }>,
        nextSeq?: number,
      ) => void;
      getOpenWorkers: () => Array<{ worker_id: string; status: string }>;
      clearConversationCache: () => void;
    }>("core/state");

    mod.clearConversationCache();
    mod.state.workers = [
      { worker_id: "w-1", status: "running" },
      { worker_id: "w-2", status: "closed" },
    ];
    assert.deepEqual(
      mod.getOpenWorkers().map((w) => w.worker_id),
      ["w-1"],
    );

    mod.applyWorkerEvents(
      mod.state.eventsByWorker,
      mod.state.cursorByWorker,
      "w-1",
      [
        { seq: 1, type: "user_prompt" },
        { seq: 2, type: "user_steer", status: "pending" },
      ],
      2,
    );
    // Duplicate seq 1 must be ignored; user_steer_applied flips seq 2 status to applied
    mod.applyWorkerEvents(
      mod.state.eventsByWorker,
      mod.state.cursorByWorker,
      "w-1",
      [
        { seq: 1, type: "user_prompt" },
        { seq: 3, type: "user_steer_applied", target_seq: 2, status: "applied" },
        { seq: 4, type: "peer_message", status: "queued" },
        { seq: 5, type: "peer_message_updated", target_seq: 4, status: "blocked" },
        { seq: 6, type: "peer_message", status: "queued" },
        { seq: 7, type: "peer_message_updated", target_seq: 6, status: "received" },
        { seq: 8, type: "peer_message", status: "sent" },
        { seq: 9, type: "peer_message_updated", target_seq: 8, status: "delivered" },
      ],
      9,
    );

    const stored = mod.state.eventsByWorker.get("w-1") ?? [];
    assert.equal(stored.length, 9);
    assert.equal(stored[1]?.status, "applied");
    assert.equal(stored[3]?.status, "blocked");
    assert.equal(stored[5]?.status, "received");
    assert.equal(stored[7]?.status, "delivered");
    assert.equal(mod.state.cursorByWorker.get("w-1"), 9);
  });

  it("hides composer whenever there is no active worker", async () => {
    const mod = await loadUiModule<{
      state: {
        conversationId: string | null;
        showConversationPicker: boolean;
        availableConversations: Array<Record<string, unknown>>;
      };
      shouldHideComposer: (worker?: Record<string, unknown> | null) => boolean;
    }>("core/state");

    mod.state.conversationId = null;
    mod.state.showConversationPicker = false;
    mod.state.availableConversations = [];
    assert.equal(mod.shouldHideComposer(null), true);

    mod.state.availableConversations = [{ conversation_id: "conv-1" }];
    assert.equal(mod.shouldHideComposer(null), true);

    mod.state.showConversationPicker = true;
    assert.equal(mod.shouldHideComposer(null), true);

    mod.state.conversationId = "conv-1";
    assert.equal(mod.shouldHideComposer(null), true);
    assert.equal(mod.shouldHideComposer({ worker_id: "w-1", status: "running" }), false);

    mod.state.conversationId = null;
    assert.equal(mod.shouldHideComposer({ worker_id: "w-1", status: "running" }), false);
  });
});

describe("ui/scripts/core/theme.js", () => {
  it("resolves preset seeds and strong contrast flags accurately", async () => {
    const theme = await loadUiModule<{
      resolveThemeSeeds: (
        ctx: Record<string, unknown>,
        resolvedTheme: string,
      ) => Record<string, string>;
      isStrongContrastEnabled: (ctx: Record<string, unknown>) => boolean;
      normalizeConversationWidth: (raw: unknown) => string;
      resolveSubagentConversationWidth: (mainWidth: unknown) => string;
      extractConversationWidth: (ctx: Record<string, unknown>) => string;
    }>("core/theme");

    const tokyo = theme.resolveThemeSeeds(
      { "com.google.antigravity/theme": { preset: "Tokyo Night" } },
      "dark",
    );
    assert.equal(tokyo["--color-background-primary"], "#1a1b26");
    assert.equal(tokyo["--color-text-code"], "#bb9af7");

    assert.equal(theme.isStrongContrastEnabled({ strongContrast: true }), true);
    assert.equal(
      theme.isStrongContrastEnabled({ "com.google.antigravity/theme": { strongContrast: true } }),
      true,
    );
    assert.equal(theme.isStrongContrastEnabled({}), false);

    assert.equal(theme.resolveSubagentConversationWidth("fill"), "wide");
    assert.equal(theme.resolveSubagentConversationWidth("wide"), "default");
    assert.equal(theme.resolveSubagentConversationWidth("default"), "narrow");
    assert.equal(theme.resolveSubagentConversationWidth("narrow"), "narrow");
    assert.equal(theme.resolveSubagentConversationWidth("  WIDE "), "default");
    assert.equal(theme.resolveSubagentConversationWidth("unknown"), "");
    assert.equal(theme.resolveSubagentConversationWidth(null), "");
    assert.equal(theme.resolveSubagentConversationWidth(undefined), "");

    assert.equal(
      theme.extractConversationWidth({ "com.google.antigravity/conversationWidth": "fill" }),
      "fill",
    );
    assert.equal(
      theme.extractConversationWidth({
        "com.google.antigravity/layout": { conversationWidth: "wide" },
      }),
      "wide",
    );
    assert.equal(
      theme.extractConversationWidth({
        "com.google.antigravity/theme": { conversation_width: "default" },
      }),
      "default",
    );
    assert.equal(theme.extractConversationWidth({ conversationWidth: "narrow" }), "narrow");
    assert.equal(
      theme.extractConversationWidth({
        styles: { variables: { "--conversation-width": "wide" } },
      }),
      "wide",
    );
    assert.equal(theme.extractConversationWidth({}), "");
  });
});

describe("ui/scripts/stream/markdown.js code blocks", () => {
  async function render(fence: string): Promise<string> {
    const md = await loadUiModule<{ renderMarkdown: (src: string) => string }>("stream/markdown");
    return md.renderMarkdown(`\`\`\`${fence}\nISSUES: a long sentence\n\`\`\``);
  }

  it("wraps untagged and prose blocks by default", async () => {
    for (const fence of ["", "text", "txt", "md", "Markdown"]) {
      const html = await render(fence);
      assert.match(html, /<div class="code-block" data-wrap="on">/, fence);
      assert.match(html, /aria-label="Wrap lines" aria-pressed="true"/, fence);
    }
  });

  it("keeps columns in code and diff blocks until wrapping is asked for", async () => {
    for (const fence of ["ts", "diff", "sh"]) {
      const html = await render(fence);
      assert.match(html, /<div class="code-block" data-wrap="off">/, fence);
      assert.match(html, /aria-label="Wrap lines" aria-pressed="false"/, fence);
    }
  });
});
