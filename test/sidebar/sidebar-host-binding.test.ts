import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";

describe("sidebar host binding", () => {
  it("baselines focus_seq (incl. daemon restart & Switch), auto-binds without @main leak, and upgrades to host", async () => {
    const harness = createSidebarHarness({ canMessage: true });
    const { flush, respond, sendFromHost } = harness;
    const notify = (method: string, params: Record<string, unknown>) =>
      sendFromHost({ jsonrpc: "2.0", method, params });
    await harness.answerInit({
      hostCapabilities: { serverTools: {}, message: {} },
      hostContext: { theme: "dark" },
    });

    const getPolls = () => harness.toolCalls("poll_events");
    const nowIso = new Date().toISOString();
    const unscoped = (focusSeq: number, focusConv: string | null, name: string) => ({
      conversation_id: null,
      workers: [],
      active_worker_id: null,
      events: [],
      pending_permissions: [],
      next_seq: 0,
      main_messages: [],
      focus_seq: focusSeq,
      focus_conversation_id: focusConv,
      available_conversations: focusConv
        ? [
            {
              conversation_id: focusConv,
              worker_count: 1,
              active_count: 1,
              pending_permissions: 0,
              worker_names: [name],
              last_activity_at: nowIso,
            },
          ]
        : [],
    });
    const scoped = (id: string, mainMessages: Array<Record<string, unknown>> = []) => ({
      conversation_id: id,
      workers: [],
      active_worker_id: null,
      events: [],
      pending_permissions: [],
      next_seq: 0,
      main_messages: mainMessages,
    });
    const mainMsg = [
      {
        id: "msg-auto-1",
        conversation_id: "conv-new",
        sender: "w-1",
        sender_name: "rev",
        body: "done",
        ts: nowIso,
      },
    ];
    const stream = harness.getEl("stream") as { children: Array<{ className?: string }> };
    const warningsText = harness.getEl("warningsText") as { textContent: string };
    const warningsBar = harness.getEl("warningsBar") as {
      style: Record<string, string>;
      getAttribute: (name: string) => string | null;
    };
    const switchBtn = harness.getEl("switchConvBtn") as {
      style: Record<string, string>;
      listeners: Map<string, Array<() => void>>;
    };
    const hasUiMsg = () =>
      harness.postedMessages.some(
        (m) =>
          typeof m === "object" && m !== null && (m as { method?: string }).method === "ui/message",
      );
    const replyLast = (sc: Record<string, unknown>) => {
      const p = getPolls().at(-1);
      assert.ok(p);
      respond(p.id, { structuredContent: sc });
      return p;
    };

    // Baseline focus_seq=5 on mount -> must NOT auto-attach (#53)
    replyLast(unscoped(5, "conv-old", "old"));
    await flush();
    assert.equal(stream.children.at(-1)?.className, "empty");
    assert.equal(warningsBar.style.display, "none");

    // New focus_seq=6 -> binds as "auto", shows Switch + auto-attach notice, does NOT forward @main
    notify("ui/notifications/tool-result", { structuredContent: unscoped(6, "conv-new", "new") });
    await flush();
    const pAuto = replyLast(scoped("conv-new", mainMsg));
    assert.equal(pAuto.params.arguments.conversation_id, "conv-new");
    assert.equal(switchBtn.style.display, "inline-flex");
    assert.equal(warningsBar.style.display, "block");
    assert.equal(warningsBar.getAttribute("role"), "status");
    assert.match(warningsText.textContent, /Auto-attached to conv-new \(no host scope\)/);
    await flush();
    assert.equal(hasUiMsg(), false);

    // Same-conversation upgrade "auto" -> "host" hides Switch + notice, repolls, and forwards @main
    notify("ui/notifications/host-context-changed", {
      hostContext: { conversationId: "conv-new" },
    });
    await flush();
    assert.equal(switchBtn.style.display, "none");
    assert.equal(warningsBar.style.display, "none");
    const pHost = replyLast(scoped("conv-new", mainMsg));
    assert.notEqual(pHost.id, pAuto.id);
    assert.equal(pHost.params.arguments.conversation_id, "conv-new");
    await flush();
    assert.equal(hasUiMsg(), true);

    // Host-detach resets baseline; focus_seq=9 baselines without attaching, 10 binds conv-b
    notify("ui/notifications/tool-result", { structuredContent: unscoped(9, "conv-a", "a") });
    await flush();
    replyLast(unscoped(9, "conv-a", "a"));
    await flush();
    assert.equal(stream.children.at(-1)?.className, "empty");
    notify("ui/notifications/tool-result", { structuredContent: unscoped(10, "conv-b", "b") });
    await flush();
    assert.equal(replyLast(scoped("conv-b")).params.arguments.conversation_id, "conv-b");
    await flush();

    // Switch detaches from "auto", hides auto-attach notice, and re-baselines even if focus_seq jumped
    for (const fn of switchBtn.listeners.get("click") ?? []) fn();
    await flush();
    assert.equal(warningsBar.style.display, "none");
    const pSw = replyLast(unscoped(12, "conv-stale", "s"));
    assert.equal(pSw.params.arguments.conversation_id, undefined);
    await flush();
    assert.equal(stream.children.at(-1)?.className, "empty-picker");

    // Out-of-order notification with lower focus_seq (expectedConvId undefined) must NOT reset baseline
    notify("ui/notifications/tool-result", { structuredContent: unscoped(0, "conv-r", "r") });
    await flush();
    assert.equal(getPolls().at(-1)?.id, pSw.id);
    // Serialized poll_events response (expectedConvId === null) with focus_seq=0 while lastFocusSeq=12 resets baseline to 0
    harness.runPollTimer();
    await flush();
    const pRestart = replyLast(unscoped(0, null, ""));
    assert.notEqual(pRestart.id, pSw.id);
    assert.equal(pRestart.params.arguments.conversation_id, undefined);
    await flush();
    assert.equal(stream.children.at(-1)?.className, "empty");
    notify("ui/notifications/tool-result", { structuredContent: unscoped(1, "conv-r", "r") });
    await flush();
    assert.equal(getPolls().at(-1)?.params.arguments.conversation_id, "conv-r");
  });

  it("refuses focus_seq auto-attach when concurrent conversations exist or available_conversations is omitted (#112)", async () => {
    const harness = createSidebarHarness({ canMessage: true });
    const { flush, respond, sendFromHost } = harness;
    const notify = (method: string, params: Record<string, unknown>) =>
      sendFromHost({ jsonrpc: "2.0", method, params });
    await harness.answerInit({
      hostCapabilities: { serverTools: {}, message: {} },
      hostContext: { theme: "dark" },
    });

    const getPolls = () => harness.toolCalls("poll_events");
    const nowIso = new Date().toISOString();
    const makeConv = (id: string, name: string) => ({
      conversation_id: id,
      worker_count: 1,
      active_count: 1,
      pending_permissions: 0,
      worker_names: [name],
      last_activity_at: nowIso,
    });
    const stream = harness.getEl("stream") as { children: Array<{ className?: string }> };
    const warningsText = harness.getEl("warningsText") as { textContent: string };
    const warningsBar = harness.getEl("warningsBar") as {
      style: Record<string, string>;
    };

    // Baseline focus_seq=1 with conv-108 already active
    const p0 = getPolls().at(-1);
    assert.ok(p0);
    respond(p0.id, {
      structuredContent: {
        conversation_id: null,
        workers: [],
        active_worker_id: null,
        events: [],
        pending_permissions: [],
        next_seq: 0,
        main_messages: [],
        focus_seq: 1,
        focus_conversation_id: "conv-108",
        available_conversations: [makeConv("conv-108", "issue-108-reviewer")],
      },
    });
    await flush();
    assert.equal(stream.children.at(-1)?.className, "empty");

    // Concurrent conv-105 bumps focus_seq=2 while conv-108 is also active -> must NOT auto-attach
    notify("ui/notifications/tool-result", {
      structuredContent: {
        conversation_id: null,
        workers: [],
        active_worker_id: null,
        events: [],
        pending_permissions: [],
        next_seq: 0,
        main_messages: [],
        focus_seq: 2,
        focus_conversation_id: "conv-105",
        available_conversations: [
          makeConv("conv-105", "issue-105-reviewer"),
          makeConv("conv-108", "issue-108-reviewer"),
        ],
      },
    });
    await flush();
    assert.equal(getPolls().at(-1)?.id, p0.id);
    assert.equal(stream.children.at(-1)?.className, "empty");
    assert.equal(warningsBar.style.display, "none");

    // Missing available_conversations fails closed -> must NOT auto-attach
    notify("ui/notifications/tool-result", {
      structuredContent: {
        conversation_id: null,
        workers: [],
        active_worker_id: null,
        events: [],
        pending_permissions: [],
        next_seq: 0,
        main_messages: [],
        focus_seq: 3,
        focus_conversation_id: "conv-105",
      },
    });
    await flush();
    assert.equal(getPolls().at(-1)?.id, p0.id);
    assert.equal(stream.children.at(-1)?.className, "empty");
    assert.equal(warningsBar.style.display, "none");

    // Once only conv-108 remains, focus_seq=4 auto-attaches and combines worker warning + auto-attach notice
    notify("ui/notifications/tool-result", {
      structuredContent: {
        conversation_id: null,
        workers: [],
        active_worker_id: null,
        events: [],
        pending_permissions: [],
        next_seq: 0,
        main_messages: [],
        focus_seq: 4,
        focus_conversation_id: "conv-108-long-id-value",
        available_conversations: [makeConv("conv-108-long-id-value", "issue-108-reviewer")],
      },
    });
    await flush();
    const pAuto = getPolls().at(-1);
    assert.ok(pAuto);
    assert.notEqual(pAuto.id, p0.id);
    assert.equal(pAuto.params.arguments.conversation_id, "conv-108-long-id-value");
    respond(pAuto.id, {
      structuredContent: {
        conversation_id: "conv-108-long-id-value",
        workers: [
          {
            worker_id: "w-108",
            conversation_id: "conv-108-long-id-value",
            depth: 0,
            name: "issue-108-reviewer",
            model: "gemini-4-neon",
            thought_level: "high",
            mode: "default",
            status: "idle",
            pending_permissions: 0,
            last_seq: 1,
            warnings: ["Effort downgraded"],
          },
        ],
        active_worker_id: "w-108",
        events: [],
        pending_permissions: [],
        next_seq: 1,
        main_messages: [],
      },
    });
    await flush();
    assert.equal(warningsBar.style.display, "block");
    assert.match(warningsText.textContent, /Effort downgraded/);
    assert.match(warningsText.textContent, /Auto-attached to conv-108… \(no host scope\)/);
  });

  it("extracts conversation_id from JSON-stringified tool-input args, wrapper Arguments, tool-result _meta, and text content", async () => {
    const harness = createSidebarHarness({ autoInit: true });
    const { flush, respond, sendFromHost } = harness;
    const getPolls = () => harness.toolCalls("poll_events");
    const ack = async (convId: string) => {
      const p = getPolls().at(-1);
      assert.ok(p);
      respond(p.id, { structuredContent: { conversation_id: convId, workers: [], events: [] } });
      await flush();
    };
    await flush();
    await ack("conv-ui");

    const cases: Array<[string, Record<string, unknown>, string]> = [
      [
        "ui/notifications/tool-input",
        { arguments: JSON.stringify({ Arguments: { conversation_id: "conv-str-wrap" } }) },
        "conv-str-wrap",
      ],
      [
        "ui/notifications/tool-result",
        {
          structuredContent: { conversation_id: null, workers: [], events: [] },
          _meta: { conversationId: "conv-result-meta" },
        },
        "conv-result-meta",
      ],
      [
        "ui/notifications/tool-result",
        {
          content: [{ type: "text", text: JSON.stringify({ conversation_id: "conv-text-json" }) }],
        },
        "conv-text-json",
      ],
      [
        "ui/notifications/tool-result",
        {
          result: {
            structuredContent: { conversation_id: "conv-nested-result", workers: [], events: [] },
          },
        },
        "conv-nested-result",
      ],
    ];
    for (const [method, params, expected] of cases) {
      sendFromHost({ jsonrpc: "2.0", method, params });
      await flush();
      assert.equal(getPolls().at(-1)?.params.arguments.conversation_id, expected);
      await ack(expected);
    }
  });
});
