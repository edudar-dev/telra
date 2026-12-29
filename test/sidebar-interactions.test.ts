import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSidebarHarness } from "./helpers/sidebar-harness.ts";

describe("sidebar unscoped conversation discovery & host lock-in", () => {
  it("waits instead of auto-attaching a sole conversation, and binds immediately on host tool-input", async () => {
    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq, "expected ui/initialize request");

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: { hostCapabilities: { serverTools: {} }, hostContext: { theme: "dark" } },
    });
    await new Promise((r) => setImmediate(r));

    const firstPoll = harness.postedMessages.find(
      (
        m,
      ): m is {
        id: number;
        method: string;
        params: { name: string; arguments: Record<string, unknown> };
      } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "tools/call" &&
        (m as { params?: { name?: string } }).params?.name === "poll_events",
    );
    assert.ok(firstPoll, "expected initial unscoped poll_events call");
    assert.equal(firstPoll.params.arguments.conversation_id, undefined);

    // Respond with a single available conversation -> must stay in waiting state (no silent auto-attach)
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: firstPoll.id,
      result: {
        structuredContent: {
          conversation_id: null,
          workers: [],
          active_worker_id: null,
          events: [],
          pending_permissions: [],
          next_seq: 0,
          main_messages: [],
          available_conversations: [
            {
              conversation_id: "conv-sole",
              worker_count: 1,
              active_count: 1,
              pending_permissions: 0,
              worker_names: ["auditor"],
              last_activity_at: new Date().toISOString(),
            },
          ],
        },
      },
    });
    await new Promise((r) => setImmediate(r));

    const switchBtn = harness.elementsById.get("switchConvBtn") as {
      style: Record<string, string>;
      listeners: Map<string, Array<() => void>>;
    };
    const stream = harness.elementsById.get("stream") as {
      children: Array<{
        className?: string;
        innerHTML?: string;
        children: Array<{
          className?: string;
          children: Array<{ className?: string; textContent?: string; onclick?: () => void }>;
        }>;
      }>;
    };
    assert.equal(switchBtn.style.display, "none");
    const composerWrap = harness.getEl("composerWrap") as { style: Record<string, string> };
    const promptInput = harness.getEl("promptInput") as { disabled: boolean };
    const steerBtn = harness.getEl("steerBtn") as { disabled: boolean };
    const interruptBtn = harness.getEl("interruptBtn") as { disabled: boolean };
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    const waiting = stream.children.at(-1);
    assert.equal(waiting?.className, "empty");
    assert.match(waiting?.innerHTML ?? "", /Waiting for sub-agents in this conversation/);
    const browseBtn = waiting?.children[0]?.children[0];
    assert.equal(browseBtn?.textContent, "Select another conversation (1)");

    const pollsBeforeHost = harness.postedMessages.filter(
      (
        m,
      ): m is {
        id: number;
        method: string;
        params: { name: string; arguments: Record<string, unknown> };
      } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "tools/call" &&
        (m as { params?: { name?: string } }).params?.name === "poll_events",
    );
    assert.equal(pollsBeforeHost.length, 1);

    // Host sends conversation_id via tool-input -> binds and polls scoped immediately
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: { conversation_id: "conv-sole" } },
    });
    await new Promise((r) => setImmediate(r));

    assert.equal(switchBtn.style.display, "none");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    const scopedPoll = harness.postedMessages
      .filter(
        (
          m,
        ): m is {
          id: number;
          method: string;
          params: { name: string; arguments: Record<string, unknown> };
        } =>
          typeof m === "object" &&
          m !== null &&
          (m as { method?: string }).method === "tools/call" &&
          (m as { params?: { name?: string } }).params?.name === "poll_events",
      )
      .at(-1);
    assert.equal(scopedPoll?.params.arguments.conversation_id, "conv-sole");

    // Composer appears once the scoped conversation reports an active worker
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: scopedPoll?.id,
      result: {
        structuredContent: {
          conversation_id: "conv-sole",
          workers: [
            {
              worker_id: "w-sole",
              name: "sole-worker",
              status: "running",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-sole",
          events: [],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(composerWrap.style.display, "");
    assert.equal(promptInput.disabled, false);

    // Clicking switchConvBtn while host-scoped must be a no-op
    const pollCountBefore = harness.postedMessages.length;
    for (const fn of switchBtn.listeners.get("click") ?? []) fn();
    assert.equal(harness.postedMessages.length, pollCountBefore);
    assert.equal(switchBtn.style.display, "none");
  });

  it("shows waiting fallback by default, opens picker only on explicit action, supports Back and Switch detach", async () => {
    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: { hostCapabilities: { serverTools: {} }, hostContext: { theme: "dark" } },
    });
    await new Promise((r) => setImmediate(r));

    const getLastPoll = () =>
      harness.postedMessages
        .filter(
          (
            m,
          ): m is {
            id: number;
            method: string;
            params: { name: string; arguments: Record<string, unknown> };
          } =>
            typeof m === "object" &&
            m !== null &&
            (m as { method?: string }).method === "tools/call" &&
            (m as { params?: { name?: string } }).params?.name === "poll_events",
        )
        .at(-1);

    const p1 = getLastPoll();
    assert.ok(p1);
    const nowIso = new Date().toISOString();
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: p1.id,
      result: {
        structuredContent: {
          conversation_id: null,
          workers: [],
          active_worker_id: null,
          events: [],
          pending_permissions: [],
          next_seq: 0,
          main_messages: [],
          available_conversations: [
            {
              conversation_id: "conv-a",
              worker_count: 1,
              active_count: 1,
              pending_permissions: 0,
              worker_names: ["alpha"],
              last_activity_at: nowIso,
            },
            {
              conversation_id: "conv-b",
              worker_count: 2,
              active_count: 0,
              pending_permissions: 1,
              worker_names: ["beta-1", "beta-2"],
              last_activity_at: nowIso,
            },
          ],
        },
      },
    });
    await new Promise((r) => setImmediate(r));

    const stream = harness.elementsById.get("stream") as {
      children: Array<{
        className?: string;
        children: Array<{
          className?: string;
          children: Array<{
            className?: string;
            textContent?: string;
            onclick?: () => void;
            children?: Array<{ onclick?: () => void; textContent?: string }>;
          }>;
        }>;
      }>;
    };
    const waiting = stream.children.at(-1);
    assert.equal(waiting?.className, "empty");
    const browseBtn = waiting?.children[0]?.children[0];
    assert.equal(browseBtn?.textContent, "Select another conversation (2)");

    const composerWrap = harness.getEl("composerWrap") as { style: Record<string, string> };
    const promptInput = harness.getEl("promptInput") as {
      value: string;
      disabled: boolean;
      selectionStart: number;
      dispatch: (type: string) => void;
    };
    const steerBtn = harness.getEl("steerBtn") as { disabled: boolean };
    const interruptBtn = harness.getEl("interruptBtn") as { disabled: boolean };
    const mentionPopover = harness.getEl("mentionPopover") as {
      classList: { contains: (name: string) => boolean };
    };
    // Waiting state hides composer, disables controls, and closes mention popover
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(mentionPopover.classList.contains("open"), false);
    // With no tabs, switch button or warnings, the top bar has nothing to show
    const topbar = harness.getEl("topbar") as { style: Record<string, string> };
    assert.equal(topbar.style.display, "none");

    // Open picker explicitly -> shows 2 sessions, Back button, and keeps composer hidden
    browseBtn?.onclick?.();
    await new Promise((r) => setImmediate(r));

    let picker = stream.children.at(-1);
    assert.equal(picker?.className, "empty-picker");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    const backBtn = picker?.children[0]?.children[0]?.children?.[1];
    assert.equal(backBtn?.textContent, "Back");
    assert.equal(picker?.children[1]?.children.length, 2);

    // Clicking Back returns to waiting state and keeps composer hidden
    backBtn?.onclick?.();
    await new Promise((r) => setImmediate(r));
    assert.equal(stream.children.at(-1)?.className, "empty");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);

    // Re-open picker and click second conversation -> manually attaches, shows switchConvBtn and composer
    stream.children.at(-1)?.children[0]?.children[0]?.onclick?.();
    await new Promise((r) => setImmediate(r));
    picker = stream.children.at(-1);
    assert.equal(composerWrap.style.display, "none");
    const convList = picker?.children[1];
    convList?.children[1]?.onclick?.();
    await new Promise((r) => setImmediate(r));

    const switchBtn = harness.elementsById.get("switchConvBtn") as {
      style: Record<string, string>;
      listeners: Map<string, Array<() => void>>;
    };
    assert.equal(switchBtn.style.display, "inline-flex");
    assert.equal(topbar.style.display, "");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    const p2 = getLastPoll();
    assert.equal(p2?.params.arguments.conversation_id, "conv-b");

    // Resolve p2 with an active worker -> composer appears, open mention popover, then manually detach -> opens picker directly even with 1 conv, hides composer and closes popover
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: p2?.id,
      result: {
        structuredContent: {
          conversation_id: "conv-b",
          workers: [
            {
              worker_id: "w-b",
              name: "beta",
              status: "running",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-b",
          events: [],
          pending_permissions: [],
          next_seq: 1,
          main_messages: [],
        },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(composerWrap.style.display, "");
    assert.equal(promptInput.disabled, false);

    promptInput.value = "@";
    promptInput.selectionStart = 1;
    promptInput.dispatch("input");
    assert.equal(mentionPopover.classList.contains("open"), true);

    for (const fn of switchBtn.listeners.get("click") ?? []) fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(switchBtn.style.display, "none");
    assert.equal(promptInput.value, "");
    assert.equal(mentionPopover.classList.contains("open"), false);

    const p3 = getLastPoll();
    assert.equal(p3?.params.arguments.conversation_id, undefined);
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: p3?.id,
      result: {
        structuredContent: {
          conversation_id: null,
          workers: [],
          active_worker_id: null,
          events: [],
          pending_permissions: [],
          next_seq: 0,
          main_messages: [],
          available_conversations: [
            {
              conversation_id: "conv-a",
              worker_count: 1,
              active_count: 1,
              pending_permissions: 0,
              worker_names: ["alpha"],
              last_activity_at: nowIso,
            },
          ],
        },
      },
    });
    await new Promise((r) => setImmediate(r));

    // Must remain detached showing picker instead of auto-attaching, with composer hidden
    assert.equal(switchBtn.style.display, "none");
    assert.equal(stream.children.at(-1)?.className, "empty-picker");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(mentionPopover.classList.contains("open"), false);
    assert.equal(getLastPoll()?.id, p3?.id);

    // If available_conversations becomes empty, picker collapses back to waiting state with composer still hidden
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: null,
          workers: [],
          active_worker_id: null,
          events: [],
          pending_permissions: [],
          next_seq: 0,
          main_messages: [],
          available_conversations: [],
        },
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(stream.children.at(-1)?.className, "empty");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(mentionPopover.classList.contains("open"), false);
  });

  it("keeps composer hidden and @main send disabled on waiting screen, and closes mention popover on host detach", async () => {
    const harness = createSidebarHarness({ autoInit: true, canMessage: true });
    await harness.flush();
    const composerWrap = harness.getEl("composerWrap") as { style: Record<string, string> };
    const promptInput = harness.getEl("promptInput") as {
      value: string;
      disabled: boolean;
      selectionStart: number;
      dispatch: (type: string) => void;
    };
    const steerBtn = harness.getEl("steerBtn") as { disabled: boolean };
    const interruptBtn = harness.getEl("interruptBtn") as { disabled: boolean };
    const mentionPopover = harness.getEl("mentionPopover") as {
      classList: { contains: (name: string) => boolean };
    };

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: null,
          workers: [],
          active_worker_id: null,
          events: [],
          pending_permissions: [],
          next_seq: 0,
          main_messages: [],
          available_conversations: [],
        },
      },
    });

    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);

    // Even if input is programmatically populated with @main while canMessage is true, #steerBtn stays disabled
    promptInput.value = "@main hello";
    promptInput.selectionStart = promptInput.value.length;
    promptInput.dispatch("input");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(mentionPopover.classList.contains("open"), false);

    // Attach to a scoped conversation with no workers -> composer stays hidden and @main stays disabled
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-attached",
          workers: [],
          active_worker_id: null,
          events: [],
          pending_permissions: [],
          next_seq: 0,
          main_messages: [],
        },
      },
    });
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(mentionPopover.classList.contains("open"), false);

    // clearConversationCache() cleared promptInput on attach; re-populate @main to verify the guard on the scoped empty screen
    promptInput.value = "@main hello";
    promptInput.selectionStart = promptInput.value.length;
    promptInput.dispatch("input");
    assert.equal(composerWrap.style.display, "none");
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(mentionPopover.classList.contains("open"), false);

    // Spawning an active worker restores composer; closing the last worker hides it and closes mention popover
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-attached",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "running",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-1",
          events: [],
          pending_permissions: [],
          next_seq: 1,
          main_messages: [],
        },
      },
    });
    assert.equal(composerWrap.style.display, "");
    assert.equal(promptInput.disabled, false);

    promptInput.value = "@";
    promptInput.selectionStart = 1;
    promptInput.dispatch("input");
    assert.equal(mentionPopover.classList.contains("open"), true);

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-attached",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "closed",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 1,
            },
          ],
          active_worker_id: null,
          events: [],
          pending_permissions: [],
          next_seq: 1,
          main_messages: [],
        },
      },
    });
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(mentionPopover.classList.contains("open"), false);
    const emptyScopedStream = harness.getEl("stream") as { children: Array<{ innerHTML: string }> };
    assert.match(
      emptyScopedStream.children.at(-1)?.innerHTML ?? "",
      /No workers in this conversation yet/,
    );

    // Spawning another worker restores composer; host-detaching back to waiting hides it and closes mention popover
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-attached",
          workers: [
            {
              worker_id: "w-2",
              name: "worker-2",
              status: "running",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-2",
          events: [],
          pending_permissions: [],
          next_seq: 1,
          main_messages: [],
        },
      },
    });
    assert.equal(composerWrap.style.display, "");
    assert.equal(promptInput.disabled, false);

    promptInput.value = "@";
    promptInput.selectionStart = 1;
    promptInput.dispatch("input");
    assert.equal(mentionPopover.classList.contains("open"), true);

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: null,
          workers: [],
          active_worker_id: null,
          events: [],
          pending_permissions: [],
          next_seq: 0,
          main_messages: [],
          available_conversations: [],
        },
      },
    });
    assert.equal(composerWrap.style.display, "none");
    assert.equal(promptInput.disabled, true);
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
    assert.equal(promptInput.value, "");
    assert.equal(mentionPopover.classList.contains("open"), false);
  });

  it("baselines focus_seq (incl. daemon restart & Switch), auto-binds without @main leak, and upgrades to host", async () => {
    const harness = createSidebarHarness({ canMessage: true });
    const { flush, respond, sendFromHost } = harness;
    const notify = (method: string, params: Record<string, unknown>) =>
      sendFromHost({ jsonrpc: "2.0", method, params });
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);
    respond(initReq.id, {
      hostCapabilities: { serverTools: {}, message: {} },
      hostContext: { theme: "dark" },
    });
    await flush();

    type PollMsg = { id: number; params: { name: string; arguments: Record<string, unknown> } };
    const getPolls = () =>
      harness.postedMessages.filter(
        (m): m is PollMsg =>
          typeof m === "object" &&
          m !== null &&
          (m as { method?: string }).method === "tools/call" &&
          (m as { params?: { name?: string } }).params?.name === "poll_events",
      );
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
    const warningsBar = harness.getEl("warningsBar") as {
      style: Record<string, string>;
      textContent: string;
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
    assert.match(warningsBar.textContent, /Auto-attached to conv-new \(no host scope\)/);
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
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);
    respond(initReq.id, {
      hostCapabilities: { serverTools: {}, message: {} },
      hostContext: { theme: "dark" },
    });
    await flush();

    type PollMsg = { id: number; params: { name: string; arguments: Record<string, unknown> } };
    const getPolls = () =>
      harness.postedMessages.filter(
        (m): m is PollMsg =>
          typeof m === "object" &&
          m !== null &&
          (m as { method?: string }).method === "tools/call" &&
          (m as { params?: { name?: string } }).params?.name === "poll_events",
      );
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
    const warningsBar = harness.getEl("warningsBar") as {
      style: Record<string, string>;
      textContent: string;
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
    assert.match(warningsBar.textContent, /Effort downgraded/);
    assert.match(warningsBar.textContent, /Auto-attached to conv-108… \(no host scope\)/);
  });

  it("extracts conversation_id from JSON-stringified tool-input args, wrapper Arguments, tool-result _meta, and text content", async () => {
    const harness = createSidebarHarness({ autoInit: true });
    const { flush, respond, sendFromHost } = harness;
    const getPolls = () =>
      harness.postedMessages.filter(
        (m): m is { id: number; params: { name: string; arguments: Record<string, unknown> } } =>
          typeof m === "object" &&
          m !== null &&
          (m as { method?: string }).method === "tools/call" &&
          (m as { params?: { name?: string } }).params?.name === "poll_events",
      );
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

  it("uses unique SVG mask/filter IDs across model selector trigger and popover rows", async () => {
    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: { hostCapabilities: { serverTools: {} }, hostContext: { theme: "dark" } },
    });
    await new Promise((r) => setImmediate(r));

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-svg",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              model: "gemini-carbon",
              thought_level: "high",
              mode: "auto",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-1",
          events: [],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

    const modelPickerBtn = harness.elementsById.get("modelPickerBtn") as {
      listeners: Map<string, Array<(e: { stopPropagation: () => void }) => void>>;
    };
    for (const fn of modelPickerBtn.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }

    const modelPickerLabel = harness.elementsById.get("modelPickerLabel") as {
      innerHTML: string;
    };
    const modelPopover = harness.elementsById.get("modelPopover") as {
      children: Array<{ innerHTML?: string }>;
    };

    const triggerHtml = String(modelPickerLabel.innerHTML);
    const popoverRowHtmls = modelPopover.children
      .map((c) => String(c.innerHTML || ""))
      .filter((h) => h.includes("sparkle-icon"));
    assert.equal(popoverRowHtmls.length, 4, "expected 4 model rows with sparkle icons");

    const allSnippets = [triggerHtml, ...popoverRowHtmls];
    const seenIds = new Set<string>();
    for (const snippet of allSnippets) {
      const defIds = Array.from(snippet.matchAll(/\bid="([^"]+)"/g), (m) => m[1] ?? "").filter(
        Boolean,
      );
      const refIds = Array.from(snippet.matchAll(/url\(#([^)]+)\)/g), (m) => m[1] ?? "").filter(
        Boolean,
      );
      assert.ok(defIds.length > 0, `expected SVG def IDs in ${snippet}`);
      assert.ok(refIds.length > 0, `expected SVG url(#...) refs in ${snippet}`);
      const localDefSet = new Set(defIds);
      for (const refId of refIds) {
        assert.ok(
          localDefSet.has(refId),
          `url(#${refId}) must reference an ID defined in the same SVG`,
        );
      }
      for (const defId of defIds) {
        assert.equal(
          seenIds.has(defId),
          false,
          `duplicate SVG id "${defId}" would break rendering when popover is display:none`,
        );
        seenIds.add(defId);
      }
    }
    assert.equal(seenIds.size, 5 * 8);
  });

  it("opens effort flyout on model row hover, aligns it to the hovered row, and commits selections cleanly", async () => {
    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: { hostCapabilities: { serverTools: {} }, hostContext: { theme: "dark" } },
    });
    await new Promise((r) => setImmediate(r));

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-picker",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              model: "gemini-carbon",
              thought_level: "high",
              mode: "auto",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-1",
          events: [],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

    type MockRow = {
      innerHTML: string;
      className: string;
      offsetTop: number;
      style: Record<string, string>;
      children: MockRow[];
      classList: { contains: (name: string) => boolean };
      onmouseenter?: () => void;
      onmouseleave?: () => void;
      onclick?: (e: { stopPropagation: () => void }) => void;
    };

    const modelPickerBtn = harness.elementsById.get("modelPickerBtn") as {
      listeners: Map<string, Array<(e: { stopPropagation: () => void }) => void>>;
    };
    const modelPopover = harness.elementsById.get("modelPopover") as MockRow;

    // Open popover
    for (const fn of modelPickerBtn.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    assert.equal(modelPopover.classList.contains("open"), true);

    const modelRows = modelPopover.children.filter((c) => c.innerHTML.includes("sparkle-icon"));
    const flyout = modelPopover.children.find((c) => c.classList.contains("effort-flyout"));
    assert.equal(modelRows.length, 4);
    assert.ok(flyout, "expected effort-flyout container");

    // Flyout is closed until a model row is hovered
    assert.equal(flyout.classList.contains("open"), false);

    // Active model (Gemini Carbon, index 1) shows checkmark; inactive rows show chevron
    const neonRow = modelRows[0];
    const carbonRow = modelRows[1];
    const hydrogenRow = modelRows[3];
    assert.ok(neonRow && carbonRow && hydrogenRow);
    assert.equal(carbonRow.classList.contains("active"), true);
    assert.match(carbonRow.innerHTML, /popover-check/);
    assert.doesNotMatch(carbonRow.innerHTML, /class="chevron"/);
    assert.equal(neonRow.classList.contains("active"), false);
    assert.match(neonRow.innerHTML, /class="chevron"/);

    // Hovering active model opens flyout aligned to row with High checked
    carbonRow.offsetTop = 64;
    carbonRow.onmouseenter?.();
    assert.equal(carbonRow.classList.contains("hovered"), true);
    assert.equal(flyout.classList.contains("open"), true);
    assert.equal(flyout.style.top, "60px");
    assert.equal(flyout.children.length, 3, "Gemini Carbon has 3 effort levels");
    assert.equal(flyout.children[2]?.classList.contains("active"), true);
    assert.match(flyout.children[2]?.innerHTML ?? "", /popover-check/);

    // Hovering Gemini Hydrogen switches flyout in place to 4 efforts with Medium checked
    hydrogenRow.offsetTop = 124;
    hydrogenRow.onmouseenter?.();
    assert.equal(carbonRow.classList.contains("hovered"), false);
    assert.equal(hydrogenRow.classList.contains("hovered"), true);
    assert.equal(flyout.style.top, "120px");
    assert.equal(flyout.children.length, 4, "Gemini Hydrogen has 4 effort levels");
    assert.equal(flyout.children[1]?.classList.contains("active"), true);
    assert.match(flyout.children[1]?.innerHTML ?? "", /Medium/);

    // Leaving popover closes flyout and clears hovered highlight
    modelPopover.onmouseleave?.();
    assert.equal(flyout.classList.contains("open"), false);
    assert.equal(hydrogenRow.classList.contains("hovered"), false);

    // Clicking an effort row commits model + effort and closes popover
    hydrogenRow.onmouseenter?.();
    flyout.children[3]?.onclick?.({ stopPropagation: () => {} });
    assert.equal(modelPopover.classList.contains("open"), false);
    const configCalls = harness.postedMessages.filter(
      (
        m,
      ): m is {
        method: string;
        params: { name: string; arguments: Record<string, unknown> };
      } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "tools/call" &&
        (m as { params?: { name?: string } }).params?.name === "set_worker_config",
    );
    assert.deepEqual(
      { ...configCalls.at(-1)?.params.arguments },
      {
        conversation_id: "conv-picker",
        worker_id: "w-1",
        model: "gemini-hydrogen",
        thought_level: "xhigh",
      },
    );

    // Re-open and test keyboard ArrowRight/ArrowLeft navigation between model rows and effort flyout
    for (const fn of modelPickerBtn.listeners.get("click") ?? []) {
      fn({ stopPropagation: () => {} });
    }
    const kbRows = modelPopover.children.filter((c) =>
      c.innerHTML.includes("sparkle-icon"),
    ) as Array<{
      innerHTML: string;
      focus?: () => void;
      onkeydown?: (e: {
        key: string;
        preventDefault: () => void;
        stopPropagation: () => void;
      }) => void;
      onclick?: (e: { stopPropagation: () => void }) => void;
    }>;
    const kbFlyout = modelPopover.children.find((c) => c.className === "effort-flyout") as {
      classList: { contains: (n: string) => boolean };
      children: Array<{
        focus?: () => void;
        onkeydown?: (e: {
          key: string;
          preventDefault: () => void;
          stopPropagation: () => void;
        }) => void;
      }>;
    };
    assert.ok(kbRows[0] && kbFlyout);
    let focusedTarget = "";
    kbRows[0].focus = () => {
      focusedTarget = "model-0";
    };
    let rightPrevented = false;
    kbRows[0].onkeydown?.({
      key: "ArrowRight",
      preventDefault: () => {
        rightPrevented = true;
      },
      stopPropagation: () => {},
    });
    assert.equal(rightPrevented, true);
    assert.equal(kbFlyout.classList.contains("open"), true);
    assert.ok(kbFlyout.children[0]);
    let leftPrevented = false;
    kbFlyout.children[0].onkeydown?.({
      key: "ArrowLeft",
      preventDefault: () => {
        leftPrevented = true;
      },
      stopPropagation: () => {},
    });
    assert.equal(leftPrevented, true);
    assert.equal(focusedTarget, "model-0");

    // Re-open and click a model row directly -> commits model with its default effort
    kbRows[0].onclick?.({ stopPropagation: () => {} });
    assert.equal(modelPopover.classList.contains("open"), false);
    const latestConfigCall = harness.postedMessages
      .filter(
        (
          m,
        ): m is {
          method: string;
          params: { name: string; arguments: Record<string, unknown> };
        } =>
          typeof m === "object" &&
          m !== null &&
          (m as { method?: string }).method === "tools/call" &&
          (m as { params?: { name?: string } }).params?.name === "set_worker_config",
      )
      .at(-1);
    assert.deepEqual(
      { ...latestConfigCall?.params.arguments },
      {
        conversation_id: "conv-picker",
        worker_id: "w-1",
        model: "gemini-neon",
        thought_level: "medium",
      },
    );
  });

  it("disables Steer and Interrupt & Send buttons when the input box is empty and re-enables them on input", async () => {
    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: { hostCapabilities: { serverTools: {} }, hostContext: { theme: "dark" } },
    });
    await new Promise((r) => setImmediate(r));

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-composer",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "running",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-1",
          events: [],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

    const promptInput = harness.elementsById.get("promptInput") as {
      value: string;
      listeners: Map<string, Array<() => void>>;
    };
    const steerBtn = harness.elementsById.get("steerBtn") as { disabled: boolean };
    const interruptBtn = harness.elementsById.get("interruptBtn") as {
      disabled: boolean;
      listeners: Map<string, Array<() => void>>;
    };

    // Empty input disables both buttons even with an active running worker
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);

    // Whitespace-only input keeps both buttons disabled
    promptInput.value = "   \n\t  ";
    for (const fn of promptInput.listeners.get("input") ?? []) fn();
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);

    // Non-empty input enables both buttons
    promptInput.value = "Switch to plan B";
    for (const fn of promptInput.listeners.get("input") ?? []) fn();
    assert.equal(steerBtn.disabled, false);
    assert.equal(interruptBtn.disabled, false);

    // Clicking Interrupt & Send clears input and immediately disables both buttons again
    for (const fn of interruptBtn.listeners.get("click") ?? []) fn();
    assert.equal(promptInput.value, "");
    assert.equal(steerBtn.disabled, true);
    assert.equal(interruptBtn.disabled, true);
  });
});

describe("sidebar main_inbox wakeup forwarding", () => {
  const getUiMessages = (
    posted: Array<{ id?: number; method?: string; params?: Record<string, unknown> }>,
  ) => posted.filter((m) => m.method === "ui/message");

  const getAckCalls = (
    posted: Array<{ id?: number; method?: string; params?: Record<string, unknown> }>,
  ) =>
    posted.filter(
      (m) =>
        m.method === "tools/call" &&
        (m.params as { name?: string } | undefined)?.name === "ack_main_messages",
    );

  const sendPoll = (
    harness: ReturnType<typeof createSidebarHarness>,
    payload: Record<string, unknown>,
  ) => {
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: payload },
    });
  };

  it("forwards eligible main_messages to ui/message with sender label, deduplicates across polls, and acks after success", async () => {
    const harness = createSidebarHarness({
      autoInit: true,
      canMessage: true,
      conversationId: "conv-ui",
    });
    await harness.flush();

    const msg = {
      id: "msg-1",
      conversation_id: "conv-ui",
      sender: "w-1",
      sender_name: "impl",
      body: "ready for review",
      ts: new Date().toISOString(),
    };
    const payload = {
      conversation_id: "conv-ui",
      workers: [{ worker_id: "w-1", name: "impl", status: "idle", last_seq: 1 }],
      active_worker_id: "w-1",
      events: [],
      pending_permissions: [],
      next_seq: 1,
      main_messages: [msg],
    };

    sendPoll(harness, payload);
    // Second poll while first ui/message is still in flight must NOT send a duplicate
    sendPoll(harness, payload);
    await harness.flush();

    const uiMsgs = getUiMessages(harness.postedMessages);
    assert.equal(uiMsgs.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(uiMsgs[0]?.params)), {
      role: "user",
      content: [{ type: "text", text: "[Message from impl (w-1)]\nready for review" }],
    });
    assert.equal(getAckCalls(harness.postedMessages).length, 0);

    // Resolve ui/message -> triggers ack_main_messages scoped to conv-ui
    assert.ok(uiMsgs[0]?.id);
    harness.respond(uiMsgs[0].id, {});
    await harness.flush();

    const ackCalls = getAckCalls(harness.postedMessages);
    assert.equal(ackCalls.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(ackCalls[0]?.params?.arguments)), {
      conversation_id: "conv-ui",
      message_ids: ["msg-1"],
    });

    // A poll arriving while ack_main_messages is still in flight must NOT fire a duplicate ack
    sendPoll(harness, payload);
    await harness.flush();
    assert.equal(getUiMessages(harness.postedMessages).length, 1);
    assert.equal(getAckCalls(harness.postedMessages).length, 1);

    // Fail the first ack response transiently -> next poll retries ack ONLY without re-sending ui/message
    assert.ok(ackCalls[0]?.id);
    harness.respond(ackCalls[0].id, { isError: true });
    await harness.flush();

    sendPoll(harness, payload);
    await harness.flush();

    assert.equal(getUiMessages(harness.postedMessages).length, 1);
    const ackCallsAfter = getAckCalls(harness.postedMessages);
    assert.equal(ackCallsAfter.length, 2);
    assert.ok(ackCallsAfter[1]?.id);
    harness.respond(ackCallsAfter[1].id, {
      structuredContent: { acked_ids: ["msg-1"], remaining: 0 },
    });
    await harness.flush();

    // Even if a stale payload arrives again, msg-1 is never sent or acked again
    sendPoll(harness, payload);
    await harness.flush();
    assert.equal(getUiMessages(harness.postedMessages).length, 1);
    assert.equal(getAckCalls(harness.postedMessages).length, 2);
  });

  it("enforces hostCapabilities.message guard, conversation scoping, and delivered_to_waiter skip", async () => {
    // 1) hostCapabilities.message = false -> never forwards or acks
    const noCap = createSidebarHarness({
      autoInit: true,
      canMessage: false,
      conversationId: "conv-nocap",
    });
    await noCap.flush();
    sendPoll(noCap, {
      conversation_id: "conv-nocap",
      workers: [],
      active_worker_id: null,
      events: [],
      pending_permissions: [],
      next_seq: 0,
      main_messages: [
        {
          id: "msg-nocap",
          conversation_id: "conv-nocap",
          sender: "w-1",
          body: "keep in inbox",
          ts: new Date().toISOString(),
        },
      ],
    });
    await noCap.flush();
    assert.equal(getUiMessages(noCap.postedMessages).length, 0);
    assert.equal(getAckCalls(noCap.postedMessages).length, 0);

    // 2) Cross-conversation message and delivered_to_waiter message are ignored
    const scoped = createSidebarHarness({
      autoInit: true,
      canMessage: true,
      conversationId: "conv-scope",
    });
    await scoped.flush();
    sendPoll(scoped, {
      conversation_id: "conv-scope",
      workers: [],
      active_worker_id: null,
      events: [],
      pending_permissions: [],
      next_seq: 0,
      main_messages: [
        {
          id: "msg-other-conv",
          conversation_id: "conv-other",
          sender: "w-x",
          body: "wrong conv",
          ts: new Date().toISOString(),
        },
        {
          id: "msg-waiter",
          conversation_id: "conv-scope",
          sender: "w-1",
          body: "already delivered to wait",
          ts: new Date().toISOString(),
          delivered_to_waiter: true,
        },
      ],
    });
    await scoped.flush();
    assert.equal(getUiMessages(scoped.postedMessages).length, 0);
    assert.equal(getAckCalls(scoped.postedMessages).length, 0);

    // 3) Unscoped response (conversation_id: null) never forwards
    const unscoped = createSidebarHarness({ autoInit: false });
    const initMsg = unscoped.postedMessages.find((m) => m.method === "ui/initialize");
    assert.ok(initMsg?.id);
    unscoped.respond(initMsg.id, { hostCapabilities: { message: true }, hostContext: {} });
    await unscoped.flush();
    sendPoll(unscoped, {
      conversation_id: null,
      workers: [],
      active_worker_id: null,
      events: [],
      pending_permissions: [],
      next_seq: 0,
      main_messages: [
        {
          id: "msg-unscoped",
          conversation_id: "",
          sender: "w-1",
          body: "should not forward",
          ts: new Date().toISOString(),
        },
      ],
    });
    await unscoped.flush();
    assert.equal(getUiMessages(unscoped.postedMessages).length, 0);
    assert.equal(getAckCalls(unscoped.postedMessages).length, 0);

    // 4) Manual fallback picker scope (scopeSource === "manual") must neither forward nor ack
    const manual = createSidebarHarness({ autoInit: false });
    const manualInit = manual.postedMessages.find((m) => m.method === "ui/initialize");
    assert.ok(manualInit?.id);
    manual.respond(manualInit.id, { hostCapabilities: { message: true }, hostContext: {} });
    await manual.flush();

    const manualFirstPoll = manual.postedMessages
      .filter(
        (m): m is { id: number; method: string; params?: { name?: string } } =>
          m.method === "tools/call" && (m.params as { name?: string })?.name === "poll_events",
      )
      .at(-1);
    assert.ok(manualFirstPoll?.id);
    manual.respond(manualFirstPoll.id, {
      structuredContent: {
        conversation_id: null,
        workers: [],
        active_worker_id: null,
        events: [],
        pending_permissions: [],
        next_seq: 0,
        main_messages: [],
        available_conversations: [
          {
            conversation_id: "conv-manual",
            worker_count: 1,
            active_count: 0,
            pending_permissions: 0,
            worker_names: ["other"],
            last_activity_at: new Date().toISOString(),
          },
        ],
      },
    });
    await manual.flush();

    const stream = manual.elementsById.get("stream") as {
      children: Array<{
        children: Array<{
          children: Array<{ onclick?: () => void }>;
          onclick?: () => void;
        }>;
      }>;
    };
    stream.children.at(-1)?.children[0]?.children[0]?.onclick?.();
    await manual.flush();
    stream.children.at(-1)?.children[1]?.children[0]?.onclick?.();
    await manual.flush();

    const manualScopedPoll = manual.postedMessages
      .filter(
        (
          m,
        ): m is {
          id: number;
          method: string;
          params: { name: string; arguments: Record<string, unknown> };
        } => m.method === "tools/call" && (m.params as { name?: string })?.name === "poll_events",
      )
      .at(-1);
    assert.equal(manualScopedPoll?.params.arguments.conversation_id, "conv-manual");
    manual.respond(manualScopedPoll.id, {
      structuredContent: {
        conversation_id: "conv-manual",
        workers: [{ worker_id: "w-m", name: "other", status: "idle", last_seq: 1 }],
        active_worker_id: "w-m",
        events: [],
        pending_permissions: [],
        next_seq: 1,
        main_messages: [
          {
            id: "msg-manual-other",
            conversation_id: "conv-manual",
            sender: "w-m",
            sender_name: "other",
            body: "must not leak into host chat",
            ts: new Date().toISOString(),
          },
        ],
      },
    });
    await manual.flush();
    assert.equal(getUiMessages(manual.postedMessages).length, 0);
    assert.equal(getAckCalls(manual.postedMessages).length, 0);
  });

  it("preserves failed ui/message delivery in main_inbox without acking and applies retry backoff", async () => {
    const harness = createSidebarHarness({
      autoInit: true,
      canMessage: true,
      conversationId: "conv-fail",
    });
    await harness.flush();

    const payload = {
      conversation_id: "conv-fail",
      workers: [{ worker_id: "w-1", name: "impl", status: "idle", last_seq: 1 }],
      active_worker_id: "w-1",
      events: [],
      pending_permissions: [],
      next_seq: 1,
      main_messages: [
        {
          id: "msg-fail",
          conversation_id: "conv-fail",
          sender: "w-1",
          sender_name: "impl",
          body: "quota hit",
          ts: new Date().toISOString(),
        },
      ],
    };

    sendPoll(harness, payload);
    await harness.flush();

    const firstMsg = getUiMessages(harness.postedMessages)[0];
    assert.ok(firstMsg?.id);
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: firstMsg.id,
      error: { code: -32000, message: "quota exhausted" },
    });
    await harness.flush();

    // Must NOT ack a failed ui/message
    assert.equal(getAckCalls(harness.postedMessages).length, 0);

    // Immediate next poll should back off rather than hammering the host
    sendPoll(harness, payload);
    await harness.flush();
    assert.equal(getUiMessages(harness.postedMessages).length, 1);
    assert.equal(getAckCalls(harness.postedMessages).length, 0);
  });
});

describe("sidebar context window popover", () => {
  it("toggles on click, updates live, dismisses on outside click/Escape/missing usage, and never shows quota", () => {
    const harness = createSidebarHarness({ autoInit: true, conversationId: "conv-ctx" });
    const sendPoll = (workers: Array<Record<string, unknown>>) => {
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          structuredContent: {
            conversation_id: "conv-ctx",
            workers,
            active_worker_id: workers[0]?.worker_id ?? null,
            events: [],
            pending_permissions: [],
            next_seq: 1,
          },
        },
      });
    };

    const ctxBtn = harness.getEl("contextUsage") as {
      style: Record<string, string>;
      dataset: Record<string, string>;
      focusCalls?: number;
      focus: () => void;
      getAttribute: (k: string) => string | null;
      dispatch: (type: string, ev?: Record<string, unknown>) => void;
    };
    let focused = 0;
    ctxBtn.focus = () => {
      focused += 1;
    };
    const ctxPopover = harness.getEl("contextPopover") as {
      innerHTML: string;
      dataset: Record<string, string>;
      classList: { contains: (name: string) => boolean };
    };
    const modelPopover = harness.getEl("modelPopover") as {
      classList: { contains: (name: string) => boolean };
    };
    const modelBtn = harness.getEl("modelPickerBtn") as {
      dispatch: (type: string, ev?: Record<string, unknown>) => void;
    };

    sendPoll([
      {
        worker_id: "w-1",
        name: "worker-1",
        status: "running",
        model: "gemini-neon",
        thought_level: "medium",
        mode: "auto",
        last_seq: 1,
        context_usage: { used: 143700, size: 512000 },
      },
    ]);

    assert.equal(ctxBtn.style.display, "");
    assert.equal(ctxBtn.getAttribute("aria-expanded"), "false");
    assert.equal(ctxPopover.classList.contains("open"), false);

    // Open model popover first, then click contextUsage -> closes model popover and opens context popover
    modelBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(modelPopover.classList.contains("open"), true);
    ctxBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(modelPopover.classList.contains("open"), false);
    assert.equal(ctxPopover.classList.contains("open"), true);
    assert.equal(ctxBtn.getAttribute("aria-expanded"), "true");
    assert.equal(ctxPopover.dataset.level, "normal");
    assert.match(ctxPopover.innerHTML, /Context Window/);
    assert.match(ctxPopover.innerHTML, /28% used/);
    assert.match(ctxPopover.innerHTML, /143\.7K of 512K tokens/);
    assert.match(ctxPopover.innerHTML, /Used/);
    assert.match(ctxPopover.innerHTML, /Free/);
    assert.match(ctxPopover.innerHTML, /368\.3K/);
    assert.doesNotMatch(ctxPopover.innerHTML, /Weekly limit|5h limit|Gemini Models|Quota/i);

    // Live poll update refreshes open popover in place (including >100% clamping)
    sendPoll([
      {
        worker_id: "w-1",
        name: "worker-1",
        status: "running",
        model: "gemini-neon",
        thought_level: "medium",
        mode: "auto",
        last_seq: 2,
        context_usage: { used: 1048576, size: 1000000 },
      },
    ]);
    assert.equal(ctxPopover.classList.contains("open"), true);
    assert.equal(ctxPopover.dataset.level, "high");
    assert.match(ctxPopover.innerHTML, /105% used/);
    assert.match(ctxPopover.innerHTML, /1M of 1M tokens/);
    assert.match(ctxPopover.innerHTML, /aria-valuenow="100"/);

    // Escape closes popover and restores focus to #contextUsage
    harness.dispatchDoc("keydown", { key: "Escape" });
    assert.equal(ctxPopover.classList.contains("open"), false);
    assert.equal(ctxBtn.getAttribute("aria-expanded"), "false");
    assert.equal(focused, 1);

    // Open again, then outside click closes popover
    ctxBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(ctxPopover.classList.contains("open"), true);
    harness.dispatchDoc("click", { target: harness.getEl("stream") });
    assert.equal(ctxPopover.classList.contains("open"), false);

    // Open again, then click toggle closes popover
    ctxBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(ctxPopover.classList.contains("open"), true);
    ctxBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(ctxPopover.classList.contains("open"), false);

    // Open again, then absent context_usage closes popover and hides button
    ctxBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(ctxPopover.classList.contains("open"), true);
    sendPoll([
      {
        worker_id: "w-1",
        name: "worker-1",
        status: "running",
        model: "gemini-neon",
        thought_level: "medium",
        mode: "auto",
        last_seq: 3,
      },
    ]);
    assert.equal(ctxPopover.classList.contains("open"), false);
    assert.equal(ctxBtn.style.display, "none");
  });
});

describe("sidebar host bridge", () => {
  it("answers only messages sent by the host window", () => {
    const harness = createSidebarHarness();
    const ping = { jsonrpc: "2.0", id: 901, method: "ping" };
    const replies = () => harness.postedMessages.filter((message) => message.id === ping.id).length;

    harness.sendFrom({}, ping);
    assert.equal(replies(), 0);

    harness.sendFromHost(ping);
    assert.equal(replies(), 1);
  });
});
