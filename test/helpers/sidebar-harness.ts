import assert from "node:assert/strict";
import vm from "node:vm";
import { assembleSidebarHtml } from "../../src/sidebar-html.ts";

export interface SidebarHarnessOptions {
  autoInit?: boolean;
  canMessage?: boolean;
  conversationId?: string;
  transformScript?: (script: string) => string;
  html?: string;
}

export type ToolCall = {
  id: number;
  method: "tools/call";
  params: { name: string; arguments: Record<string, unknown> };
};

/** A worker as `poll_events` reports it. */
export function pollWorker(
  workerId: string,
  name: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    worker_id: workerId,
    name,
    status: "idle",
    model: "gemini-neon",
    thought_level: "medium",
    mode: "auto",
    last_seq: 1,
    ...overrides,
  };
}

/** The `structuredContent` of a `poll_events` reply. */
export function pollPayload(
  conversationId: string | null,
  overrides: Record<string, unknown> = {},
) {
  return {
    conversation_id: conversationId,
    workers: [],
    active_worker_id: null,
    events: [],
    pending_permissions: [],
    next_seq: 0,
    ...overrides,
  };
}

const DEFAULT_INIT_RESULT = {
  hostCapabilities: { serverTools: {} },
  hostContext: { theme: "dark" },
};

// The bridge arms this timer per request; it is not a poll timer.
const RPC_TIMEOUT_MS = 20_000;
const LONGEST_POLL_DELAY_MS = 30_000;

export function createSidebarHarness(opts: SidebarHarnessOptions = {}) {
  const html = opts.html ?? assembleSidebarHtml();
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  const rawScriptSource = scriptMatch?.[1];
  assert.ok(rawScriptSource, "expected inline <script> in assembled sidebar HTML");
  const patchSignature = "function patchChildren(container, content) {";
  assert.ok(rawScriptSource.includes(patchSignature), "expected patchChildren in sidebar script");
  // The fake DOM cannot be patched in place, so it replaces the content; test/e2e covers patching.
  const replacingScript = rawScriptSource.replace(
    patchSignature,
    `${patchSignature}\ncontainer.innerHTML = "";\ncontainer.appendChild(content);\nreturn;`,
  );
  const scriptSource = opts.transformScript
    ? opts.transformScript(replacingScript)
    : replacingScript;

  const attrs = new Map<string, string>();
  const styleProps = new Map<string, string>();
  const headChildren: Array<Record<string, unknown>> = [];
  const messageListeners: Array<(event: { source: unknown; data: unknown }) => void> = [];
  const mediaListeners: Array<(event: { matches: boolean }) => void> = [];
  const postedMessages: Array<{
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
  }> = [];

  const makeEl = (tag = "div") => {
    const classSet = new Set<string>();
    const elAttrs = new Map<string, string>();
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const children: Array<Record<string, unknown>> = [];
    let innerHtmlVal = "";
    const el: Record<string, unknown> = {
      tagName: tag.toUpperCase(),
      id: "",
      textContent: "",
      get innerHTML() {
        return innerHtmlVal;
      },
      set innerHTML(val: string) {
        innerHtmlVal = String(val);
        children.length = 0;
      },
      get className() {
        return Array.from(classSet).join(" ");
      },
      set className(val: string) {
        classSet.clear();
        for (const name of String(val).split(/\s+/).filter(Boolean)) {
          classSet.add(name);
        }
      },
      value: "",
      placeholder: "",
      disabled: false,
      hidden: false,
      open: false,
      returnValue: "",
      title: "",
      selectionStart: 0,
      scrollHeight: 0,
      scrollTop: 0,
      clientHeight: 0,
      offsetTop: 0,
      style: {},
      dataset: {},
      children,
      listeners,
      classList: {
        add: (...names: string[]) => {
          for (const n of names) classSet.add(n);
        },
        remove: (...names: string[]) => {
          for (const n of names) classSet.delete(n);
        },
        toggle: (name: string, force?: boolean) => {
          if (force === undefined) {
            if (classSet.has(name)) classSet.delete(name);
            else classSet.add(name);
          } else if (force) classSet.add(name);
          else classSet.delete(name);
        },
        contains: (name: string) => classSet.has(name),
      },
      addEventListener: (type: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      dispatch: (type: string, event: Record<string, unknown> = {}) => {
        const list = listeners.get(type) ?? [];
        for (const fn of list) fn(event);
      },
      setAttribute: (k: string, v: string) => {
        elAttrs.set(k, String(v));
      },
      removeAttribute: (k: string) => {
        elAttrs.delete(k);
      },
      getAttribute: (k: string) => elAttrs.get(k) ?? null,
      setSelectionRange: () => {},
      appendChild: (child: Record<string, unknown>) => {
        // As in the DOM, appending a fragment moves its children.
        if (child.tagName === "FRAGMENT") {
          children.push(...(child.children as Array<Record<string, unknown>>));
        } else {
          children.push(child);
        }
        return child;
      },
      contains: (target: unknown) =>
        target === el || children.includes(target as Record<string, unknown>),
      querySelector: () => null,
      querySelectorAll: () => [],
      closest: () => null,
      focus: () => {},
      showModal: () => {
        el.open = true;
        elAttrs.set("open", "");
      },
      close: () => {
        el.open = false;
        elAttrs.delete("open");
        const list = listeners.get("close") ?? [];
        for (const fn of list) fn({});
      },
      remove: () => {
        const idx = headChildren.indexOf(el);
        if (idx >= 0) headChildren.splice(idx, 1);
      },
    };
    return el;
  };

  const elementsById = new Map<string, Record<string, unknown>>();
  const docEl = {
    setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
    removeAttribute: (k: string) => attrs.delete(k),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    style: {
      colorScheme: "",
      setProperty: (k: string, v: string) => styleProps.set(k, v),
      removeProperty: (k: string) => styleProps.delete(k),
      getPropertyValue: (k: string) => styleProps.get(k) ?? "",
    },
  };

  const parentObj = {
    postMessage: (msg: { id?: number; method?: string; params?: Record<string, unknown> }) => {
      postedMessages.push(msg);
    },
  };

  const docListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const documentObj = {
    documentElement: docEl,
    visibilityState: "visible",
    head: {
      appendChild: (node: Record<string, unknown>) => {
        headChildren.push(node);
        return node;
      },
    },
    getElementById: (id: string) => {
      const fromHead = headChildren.find((c) => c.id === id);
      if (fromHead) return fromHead;
      if (id === "host-fonts" || id === "telra-web-fonts") return null;
      if (!elementsById.has(id)) elementsById.set(id, makeEl());
      return elementsById.get(id);
    },
    createElement: (tag: string) => makeEl(tag),
    createDocumentFragment: () => makeEl("fragment"),
    addEventListener: (type: string, fn: (...args: unknown[]) => void) => {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    querySelectorAll: () => [],
  };

  const windowListeners = new Map<string, Array<() => void>>();
  const windowObj: Record<string, unknown> = {
    parent: parentObj,
    addEventListener: (type: string, fn: (event: { source: unknown; data: unknown }) => void) => {
      if (type === "message") messageListeners.push(fn);
      else windowListeners.set(type, [...(windowListeners.get(type) ?? []), fn as () => void]);
    },
    matchMedia: () => ({
      matches: true,
      addEventListener: (_type: string, fn: (event: { matches: boolean }) => void) => {
        mediaListeners.push(fn);
      },
    }),
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
  };

  let nextTimerId = 1;
  const pollTimers = new Map<number, { fn: () => void; ms: number }>();
  const rpcTimers = new Set<number>();
  const fakeSetTimeout = (fn: () => void, ms?: number) => {
    const id = nextTimerId++;
    if (ms === RPC_TIMEOUT_MS) rpcTimers.add(id);
    if (typeof ms === "number" && ms > 0 && ms <= LONGEST_POLL_DELAY_MS && ms !== RPC_TIMEOUT_MS) {
      pollTimers.set(id, { fn, ms });
    }
    return id;
  };
  const fakeClearTimeout = (id?: number) => {
    if (typeof id !== "number") return;
    pollTimers.delete(id);
    rpcTimers.delete(id);
  };

  const intervals = new Set<number>();
  const fakeSetInterval = () => {
    const id = nextTimerId++;
    intervals.add(id);
    return id;
  };
  const fakeClearInterval = (id?: number) => {
    if (typeof id === "number") intervals.delete(id);
  };

  const context = vm.createContext({
    window: windowObj,
    document: documentObj,
    console,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    JSON,
    Promise,
    Error,
    URL,
  });

  vm.runInContext(scriptSource, context);

  const sendFrom = (source: unknown, data: unknown) => {
    for (const listener of messageListeners) {
      listener({ source, data });
    }
  };

  const sendFromHost = (data: unknown) => sendFrom(parentObj, data);

  const respond = (id: number, result: unknown) => {
    sendFromHost({ jsonrpc: "2.0", id, result });
  };

  const flush = () => new Promise<void>((r) => setImmediate(r));

  const toolCalls = (name: string) =>
    postedMessages.filter(
      (m): m is ToolCall => m.method === "tools/call" && m.params?.name === name,
    );

  const answerInit = async (result: Record<string, unknown> = DEFAULT_INIT_RESULT) => {
    const init = postedMessages.find((m) => m.method === "ui/initialize");
    assert.ok(init?.id, "expected ui/initialize request");
    respond(init.id, result);
    await flush();
  };

  const answerPoll = async (structuredContent: Record<string, unknown>) => {
    const poll = toolCalls("poll_events").at(-1);
    assert.ok(poll, "expected a poll_events call");
    respond(poll.id, { structuredContent });
    await flush();
    return poll;
  };

  const sendToolResult = (structuredContent: Record<string, unknown>) => {
    sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent },
    });
  };

  const triggerSystemThemeChange = (matchesDark: boolean) => {
    for (const listener of mediaListeners) {
      listener({ matches: matchesDark });
    }
  };

  if (opts.autoInit) {
    const initMsg = postedMessages.find((m) => m.method === "ui/initialize");
    assert.ok(initMsg?.id, "expected ui/initialize request");
    respond(initMsg.id, {
      hostCapabilities: { message: opts.canMessage ?? true },
      hostContext: { conversationId: opts.conversationId ?? "conv-ui" },
    });
  }

  return {
    attrs,
    styleProps,
    headChildren,
    elementsById,
    postedMessages,
    docEl,
    sendFrom,
    sendFromHost,
    respond,
    flush,
    toolCalls,
    answerInit,
    answerPoll,
    sendToolResult,
    runPollTimer: () => {
      const fns = Array.from(pollTimers.values());
      pollTimers.clear();
      for (const { fn } of fns) fn();
    },
    pendingPollDelays: () => Array.from(pollTimers.values(), (t) => t.ms),
    activeIntervalCount: () => intervals.size,
    armedRpcTimeoutCount: () => rpcTimers.size,
    dispatchWindow: (type: string) => {
      for (const fn of windowListeners.get(type) ?? []) fn();
    },
    setVisibility: (visibility: "visible" | "hidden") => {
      documentObj.visibilityState = visibility;
    },
    triggerSystemThemeChange,
    dispatchDoc: (type: string, event: Record<string, unknown> = {}) => {
      for (const fn of docListeners.get(type) ?? []) fn(event);
    },
    getEl: (id: string) => documentObj.getElementById(id) as Record<string, unknown>,
  };
}
