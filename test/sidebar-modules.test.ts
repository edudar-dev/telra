import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  assembleSidebarHtml,
  DEFAULT_UI_DIR,
  readSidebarHtml,
  SCRIPT_FILES,
  STYLE_FILES,
  stripModuleSyntax,
} from "../src/sidebar-html.ts";

async function loadUiModule<T>(name: string): Promise<T> {
  const url = new URL(`../ui/scripts/${name}.js`, import.meta.url).href;
  return (await import(url)) as T;
}

describe("sidebar HTML assembly", () => {
  it("assembles a self-contained HTML document with valid inline JS and no external runtime fetches", () => {
    const html = assembleSidebarHtml();
    assert.match(html, /^<!doctype html>/i);
    assert.ok(html.includes("<style>"));
    assert.ok(html.includes("<script>"));
    assert.doesNotMatch(html, /\{\{STYLES\}\}/);
    assert.doesNotMatch(html, /\{\{SCRIPT\}\}/);
    assert.doesNotMatch(html, /<link\s+rel="stylesheet"/);
    assert.doesNotMatch(html, /<script\s+src=/);

    // Every style and script module contributes to the assembled document
    assert.ok(STYLE_FILES.length >= 5);
    assert.ok(SCRIPT_FILES.length >= 10);

    // Inline script must parse cleanly as valid JavaScript
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    const script = match?.[1];
    assert.ok(script, "expected inline <script> block");
    assert.doesNotThrow(() => new Function(script));
    // No stray ES module syntax left inside the IIFE
    assert.doesNotMatch(script, /^\s*import\s+/m);
    assert.doesNotMatch(script, /^\s*export\s+/m);
  });

  it("strips single-line, multi-line, and named ES module syntax cleanly", () => {
    const sample = [
      `import { a, b } from "./format.js";`,
      `import {`,
      `  c,`,
      `  d,`,
      `} from "./state.js";`,
      `export const X = 1;`,
      `export function greet(name) { return name; }`,
      `export async function run() { return 2; }`,
    ].join("\n");

    const stripped = stripModuleSyntax(sample);
    assert.doesNotMatch(stripped, /\bimport\b/);
    assert.doesNotMatch(stripped, /\bexport\b/);
    assert.match(stripped, /const X = 1;/);
    assert.match(stripped, /function greet\(name\)/);
    assert.match(stripped, /async function run\(\)/);
  });

  it("supports TELRA_SIDEBAR_HTML pointing to a custom file, modular directory, or legacy sidebar.html", () => {
    const prev = process.env.TELRA_SIDEBAR_HTML;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-sidebar-test-"));
    try {
      // 1) Custom single HTML file override
      const customFile = path.join(tmpDir, "custom.html");
      fs.writeFileSync(customFile, "<!doctype html><html><body>custom-override</body></html>");
      process.env.TELRA_SIDEBAR_HTML = customFile;
      assert.equal(readSidebarHtml(), "<!doctype html><html><body>custom-override</body></html>");

      // 2) Directory pointing to modular ui/ root
      process.env.TELRA_SIDEBAR_HTML = DEFAULT_UI_DIR;
      assert.equal(readSidebarHtml(), assembleSidebarHtml(DEFAULT_UI_DIR));

      // 3) Legacy directory containing sidebar.html (no template.html)
      const legacyDir = path.join(tmpDir, "legacy-ui");
      fs.mkdirSync(legacyDir);
      fs.writeFileSync(path.join(legacyDir, "sidebar.html"), "<html>legacy-sidebar</html>");
      process.env.TELRA_SIDEBAR_HTML = legacyDir;
      assert.equal(readSidebarHtml(), "<html>legacy-sidebar</html>");

      // 4) Legacy `<uiDir>/sidebar.html` path falls back to modular assembly
      process.env.TELRA_SIDEBAR_HTML = path.join(DEFAULT_UI_DIR, "sidebar.html");
      assert.equal(readSidebarHtml(), assembleSidebarHtml(DEFAULT_UI_DIR));

      // 5) Unset env falls back to default modular assembly
      delete process.env.TELRA_SIDEBAR_HTML;
      assert.equal(readSidebarHtml(), assembleSidebarHtml());
    } finally {
      if (prev === undefined) {
        delete process.env.TELRA_SIDEBAR_HTML;
      } else {
        process.env.TELRA_SIDEBAR_HTML = prev;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("ui/scripts/format.js", () => {
  it("escapes HTML, formats durations/relative times, shortens IDs, and extracts conversation IDs", async () => {
    const fmt = await loadUiModule<{
      escapeHtml: (s: unknown) => string;
      formatDuration: (ms: number, compact?: boolean) => string;
      formatShortConvId: (id: string) => string;
      formatCompactTokens: (count: number) => string;
      formatRelativeTime: (iso: string) => string;
      formatMainInboxWakeMessage: (
        msg: { sender?: string; sender_name?: string; body?: string },
        workers?: Array<{ worker_id: string; name?: string }>,
      ) => string;
      extractConversationId: (obj: unknown) => string;
    }>("format");

    assert.equal(
      fmt.escapeHtml(`<a href="x">&test</a>`),
      "&lt;a href=&quot;x&quot;&gt;&amp;test&lt;/a&gt;",
    );
    assert.equal(fmt.formatDuration(450), "<1s");
    assert.equal(fmt.formatDuration(450, true), "450ms");
    assert.equal(fmt.formatDuration(2400), "2s");
    assert.equal(fmt.formatDuration(125_000), "2m 5s");
    assert.equal(fmt.formatShortConvId("short-id"), "short-id");
    assert.equal(fmt.formatShortConvId("12345678-aaaa-bbbb-cccc-999988887777"), "12345678…");
    assert.equal(fmt.formatCompactTokens(0), "0");
    assert.equal(fmt.formatCompactTokens(-5), "0");
    assert.equal(fmt.formatCompactTokens(Number.NaN), "0");
    assert.equal(fmt.formatCompactTokens(950), "950");
    assert.equal(fmt.formatCompactTokens(999.5), "1K");
    assert.equal(fmt.formatCompactTokens(143_700), "143.7K");
    assert.equal(fmt.formatCompactTokens(512_000), "512K");
    assert.equal(fmt.formatCompactTokens(999_950), "1M");
    assert.equal(fmt.formatCompactTokens(1_048_576), "1M");
    assert.equal(fmt.formatCompactTokens(1_500_000), "1.5M");
    assert.equal(fmt.formatRelativeTime(new Date().toISOString()), "just now");
    assert.equal(
      fmt.formatMainInboxWakeMessage({ sender: "w-1", sender_name: "impl", body: "done" }, [
        { worker_id: "w-1", name: "other" },
      ]),
      "[Message from impl (w-1)]\ndone",
    );
    assert.equal(
      fmt.formatMainInboxWakeMessage({ sender: "w-2", body: "hi" }, [
        { worker_id: "w-2", name: "reviewer" },
      ]),
      "[Message from reviewer (w-2)]\nhi",
    );
    assert.equal(
      fmt.formatMainInboxWakeMessage({ sender: "w-3", body: "raw" }, []),
      "[Message from w-3]\nraw",
    );
    assert.equal(
      fmt.formatMainInboxWakeMessage({ sender: "", sender_name: "impl", body: "name-only" }, []),
      "[Message from impl]\nname-only",
    );
    assert.equal(fmt.extractConversationId({ conversation_id: " conv-1 " }), "conv-1");
    assert.equal(fmt.extractConversationId({ conversationId: "conv-2" }), "conv-2");
    assert.equal(fmt.extractConversationId({ conversation: { id: "conv-3" } }), "conv-3");
    assert.equal(
      fmt.extractConversationId({ _meta: { conversationId: "conv-meta" } }),
      "conv-meta",
    );
    assert.equal(
      fmt.extractConversationId({ meta: { conversation_id: "conv-meta-2" } }),
      "conv-meta-2",
    );
    assert.equal(
      fmt.extractConversationId({ _meta: { meta: { conversationId: "too-deep" } } }),
      "",
    );
    assert.equal(fmt.extractConversationId(null), "");
  });

  it("parses permission titles and builds choice lists matching backend options", async () => {
    const fmt = await loadUiModule<{
      parsePermissionDisplay: (perm: { title?: string; tool_call_id?: string } | null) => {
        kind: string;
        heading: string;
        detail: string;
      };
      buildPermissionChoices: (perm: {
        title?: string;
        tool_call_id?: string;
        options?: Array<{ optionId: string; name?: string; kind?: string }>;
      }) => Array<{
        key: string;
        decision: string;
        kind: string;
        permanent?: boolean;
        label: string;
        emphasis?: string;
        hint?: string;
      }>;
    }>("format");

    assert.deepEqual(
      fmt.parsePermissionDisplay({
        title: "Run shell command: npm run db:migrate -- --dry-run --env=staging",
      }),
      {
        kind: "command",
        heading: "Allow command?",
        detail: "npm run db:migrate -- --dry-run --env=staging",
      },
    );
    assert.deepEqual(fmt.parsePermissionDisplay({ title: "Run command: git status" }), {
      kind: "command",
      heading: "Allow command?",
      detail: "git status",
    });
    assert.deepEqual(fmt.parsePermissionDisplay({ title: "Run shell command:\necho a\necho b" }), {
      kind: "command",
      heading: "Allow command?",
      detail: "echo a\necho b",
    });
    assert.deepEqual(fmt.parsePermissionDisplay({ title: "Run shell command" }), {
      kind: "permission",
      heading: "Allow this action?",
      detail: "Run shell command",
    });
    assert.deepEqual(fmt.parsePermissionDisplay({ title: "Run shell command:   " }), {
      kind: "permission",
      heading: "Allow this action?",
      detail: "Run shell command:",
    });
    assert.deepEqual(fmt.parsePermissionDisplay({ tool_call_id: "tc-edit-1" }), {
      kind: "permission",
      heading: "Allow this action?",
      detail: "tc-edit-1",
    });
    assert.deepEqual(fmt.parsePermissionDisplay(null), {
      kind: "permission",
      heading: "Allow this action?",
      detail: "Tool approval",
    });

    // No options -> no fabricated choices
    assert.deepEqual(fmt.buildPermissionChoices({ title: "Run shell command: npm test" }), []);
    assert.deepEqual(
      fmt.buildPermissionChoices({ title: "Run shell command: npm test", options: [] }),
      [],
    );

    // Both allow_once and allow_always (+ reject_once)
    assert.deepEqual(
      fmt.buildPermissionChoices({
        title: "Run shell command: printf hi",
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow" },
          { optionId: "allow_always", kind: "allow_always", name: "Always allow" },
          { optionId: "reject_once", kind: "reject_once", name: "Deny" },
        ],
      }),
      [
        {
          key: "opt:allow_once",
          decision: "allow_once",
          kind: "allow_once",
          label: "Yes, allow this time",
        },
        {
          key: "opt:allow_always",
          decision: "allow_always",
          kind: "allow_always",
          permanent: true,
          label: "Yes, and always allow ",
          emphasis: "'printf'",
        },
        {
          key: "opt:reject_once",
          decision: "reject_once",
          kind: "reject_once",
          label: "No",
          hint: "(tell the agent what to do instead)",
        },
      ],
    );

    // Only allow_always (+ reject_once) -> no allow_once choice synthesized
    assert.deepEqual(
      fmt.buildPermissionChoices({
        title: "Edit file",
        options: [
          { optionId: "perm_1", kind: "allow_always", name: "Allow for this repo" },
          { optionId: "no", kind: "reject_once", name: "Deny" },
        ],
      }),
      [
        {
          key: "opt:perm_1",
          decision: "perm_1",
          kind: "allow_always",
          permanent: true,
          label: "Allow for this repo (always)",
        },
        {
          key: "opt:no",
          decision: "no",
          kind: "reject_once",
          label: "No",
          hint: "(tell the agent what to do instead)",
        },
      ],
    );

    // Only allow_always with generic name -> labelled as permanent
    assert.deepEqual(
      fmt.buildPermissionChoices({
        title: "Edit file",
        options: [{ optionId: "always_id", kind: "allow_always", name: "Allow" }],
      }),
      [
        {
          key: "opt:always_id",
          decision: "always_id",
          kind: "allow_always",
          permanent: true,
          label: "Yes, and always allow",
        },
      ],
    );

    // reject_always is rendered and marked permanent alongside reject_once
    assert.deepEqual(
      fmt.buildPermissionChoices({
        title: "Run shell command: rm -rf /tmp/demo",
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow" },
          { optionId: "reject_always", kind: "reject_always", name: "Never allow" },
          { optionId: "reject_once", kind: "reject_once", name: "Deny once" },
        ],
      }),
      [
        {
          key: "opt:allow_once",
          decision: "allow_once",
          kind: "allow_once",
          label: "Yes, allow this time",
        },
        {
          key: "opt:reject_once",
          decision: "reject_once",
          kind: "reject_once",
          label: "No",
          hint: "(tell the agent what to do instead)",
        },
        {
          key: "opt:reject_always",
          decision: "reject_always",
          kind: "reject_always",
          permanent: true,
          label: "Never allow",
        },
      ],
    );

    // Kindless permanent reject options are preserved with their exact optionIds
    assert.deepEqual(
      fmt.buildPermissionChoices({
        title: "Run shell command: echo hi",
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow" },
          { optionId: "reject_always_custom", name: "Always deny" },
          { optionId: "never_allow_custom", name: "Never allow" },
        ],
      }),
      [
        {
          key: "opt:allow_once",
          decision: "allow_once",
          kind: "allow_once",
          label: "Yes, allow this time",
        },
        {
          key: "opt:reject_always_custom",
          decision: "reject_always_custom",
          kind: "reject_always",
          permanent: true,
          label: "Always deny",
        },
        {
          key: "opt:never_allow_custom",
          decision: "never_allow_custom",
          kind: "reject_always",
          permanent: true,
          label: "Never allow",
        },
      ],
    );

    // Deduplicates optionIds, skips empty optionIds, and preserves custom options
    assert.deepEqual(
      fmt.buildPermissionChoices({
        title: "Custom prompt",
        options: [
          { optionId: "", kind: "allow_once", name: "Empty" },
          { optionId: "ask_later", name: "Ask again later" },
          { optionId: "ask_later", name: "Duplicate" },
        ],
      }),
      [
        {
          key: "opt:ask_later",
          decision: "ask_later",
          kind: "other",
          label: "Ask again later",
        },
      ],
    );
  });
});

describe("ui/scripts/markdown.js", () => {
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
    }>("markdown");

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

describe("ui/scripts/mentions.js", () => {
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
    }>("mentions");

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

describe("ui/scripts/state.js", () => {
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
    }>("state");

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
      ],
      3,
    );

    const stored = mod.state.eventsByWorker.get("w-1") ?? [];
    assert.equal(stored.length, 3);
    assert.equal(stored[1]?.status, "applied");
    assert.equal(mod.state.cursorByWorker.get("w-1"), 3);
  });

  it("hides composer whenever there is no active worker", async () => {
    const mod = await loadUiModule<{
      state: {
        conversationId: string | null;
        showConversationPicker: boolean;
        availableConversations: Array<Record<string, unknown>>;
      };
      shouldHideComposer: (worker?: Record<string, unknown> | null) => boolean;
    }>("state");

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

describe("ui/scripts/theme.js", () => {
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
    }>("theme");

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
