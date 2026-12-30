import assert from "node:assert/strict";
import { describe, it } from "node:test";

async function loadUiModule<T>(name: string): Promise<T> {
  const url = new URL(`../../ui/scripts/${name}.js`, import.meta.url).href;
  return (await import(url)) as T;
}

describe("ui/scripts/core/format.js", () => {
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
    }>("core/format");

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
    }>("core/format");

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
