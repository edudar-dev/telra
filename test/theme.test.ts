import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SIDEBAR_HTML_PATH = path.resolve(__dirname, "..", "ui", "sidebar.html");

function createSidebarHarness() {
  const html = fs.readFileSync(SIDEBAR_HTML_PATH, "utf8");
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  const scriptSource = scriptMatch?.[1];
  assert.ok(scriptSource, "expected inline <script> in ui/sidebar.html");

  const attrs = new Map<string, string>();
  const styleProps = new Map<string, string>();
  const headChildren: Array<Record<string, unknown>> = [];
  const messageListeners: Array<(event: { source: unknown; data: unknown }) => void> = [];
  const mediaListeners: Array<(event: { matches: boolean }) => void> = [];
  const postedMessages: unknown[] = [];

  const makeEl = (tag = "div") => {
    const classSet = new Set<string>();
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const children: Array<Record<string, unknown>> = [];
    const el: Record<string, unknown> = {
      tagName: tag.toUpperCase(),
      id: "",
      textContent: "",
      innerHTML: "",
      value: "",
      disabled: false,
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
      setAttribute: () => {},
      removeAttribute: () => {},
      getAttribute: () => null,
      appendChild: (child: Record<string, unknown>) => {
        children.push(child);
        return child;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      closest: () => null,
      focus: () => {},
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
    postMessage: (msg: unknown) => {
      postedMessages.push(msg);
    },
  };

  const documentObj = {
    documentElement: docEl,
    head: {
      appendChild: (node: Record<string, unknown>) => {
        headChildren.push(node);
        return node;
      },
    },
    getElementById: (id: string) => {
      const fromHead = headChildren.find((c) => c.id === id);
      if (fromHead) return fromHead;
      if (id === "host-fonts") return null;
      if (!elementsById.has(id)) elementsById.set(id, makeEl());
      return elementsById.get(id);
    },
    createElement: (tag: string) => makeEl(tag),
    createDocumentFragment: () => makeEl("fragment"),
    addEventListener: () => {},
    querySelectorAll: () => [],
  };

  const windowObj: Record<string, unknown> = {
    parent: parentObj,
    addEventListener: (type: string, fn: (event: { source: unknown; data: unknown }) => void) => {
      if (type === "message") messageListeners.push(fn);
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

  const context = vm.createContext({
    window: windowObj,
    document: documentObj,
    console,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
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

  const sendFromHost = (data: unknown) => {
    for (const listener of messageListeners) {
      listener({ source: parentObj, data });
    }
  };

  const triggerSystemThemeChange = (matchesDark: boolean) => {
    for (const listener of mediaListeners) {
      listener({ matches: matchesDark });
    }
  };

  return {
    attrs,
    styleProps,
    headChildren,
    elementsById,
    postedMessages,
    docEl,
    sendFromHost,
    triggerSystemThemeChange,
  };
}

describe("sidebar Antigravity theme & preset matching", () => {
  it("declares color-scheme meta, oklab color-mix, theme-aware shadows, and dynamic warning contrast", () => {
    const html = fs.readFileSync(SIDEBAR_HTML_PATH, "utf8");
    assert.match(html, /<meta\s+name="color-scheme"\s+content="light dark"\s*\/?>/);
    assert.match(html, /color-mix\(in oklab,/);
    assert.doesNotMatch(html, /color-mix\(in oklch,/);
    assert.match(html, /contrast-color\(var\(--warning\)\)/);
    assert.match(html, /color\(from var\(--warning\) xyz/);
    assert.doesNotMatch(html, /\.btn-warn\s*\{[^}]*color:\s*#181004/s);
    assert.doesNotMatch(html, /box-shadow:\s*0 12px 32px rgba\(0, 0, 0, 0\.45\)/);
    assert.doesNotMatch(html, /box-shadow:\s*0 6px 20px rgba\(0, 0, 0, 0\.28\)/);
    assert.match(html, /@media\s*\(prefers-contrast:\s*more\)/);
    assert.match(html, /@media\s*\(forced-colors:\s*active\)/);
    assert.match(html, /--accent:\s*var\(--color-ring-primary,\s*var\(--color-text-info,/);
    assert.match(html, /--accent-solid:\s*color\(from var\(--accent\) xyz x y z \/ 1\)/);
    assert.match(html, /color\(from var\(--accent\) xyz[^)]*\/ 1\)/);
    assert.match(html, /contrast-color\(var\(--accent\)\)/);
    assert.match(html, /\.model-trigger\[aria-expanded="true"\]\s*\{[^}]*var\(--accent-bg\)/s);
    assert.match(html, /\.perm-trigger\[aria-expanded="true"\]\s*\{[^}]*var\(--accent-bg\)/s);
    assert.match(html, /\.popover-row\.selected\s*\{[^}]*var\(--accent-bg\)/s);
    assert.match(html, /\.perm-opt\.selected\s*\{[^}]*var\(--accent-bg\)/s);
    assert.match(html, /\.popover-check\s*\{[^}]*var\(--accent\)/s);
    assert.match(html, /\.perm-opt-check\s*\{[^}]*var\(--accent\)/s);
  });

  it("applies host variables on initialize, clears stale variables on switch, and updates host fonts in place", async () => {
    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq, "expected ui/initialize request on boot");

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: {
        hostCapabilities: { serverTools: {} },
        hostContext: {
          theme: "dark",
          styles: {
            variables: {
              "--color-background-primary": "#1a1b26",
              "--color-background-secondary": "#24283b",
              "--color-text-info": "#7aa2f7",
              "--color-border-primary": "rgba(192, 202, 245, 0.18)",
            },
            css: {
              fonts: "@font-face { font-family: 'HostSans'; src: local('Inter'); }",
            },
          },
        },
      },
    });
    await new Promise((r) => setImmediate(r));

    assert.equal(harness.attrs.get("data-theme"), "dark");
    assert.equal(harness.docEl.style.colorScheme, "dark");
    assert.equal(harness.styleProps.get("--color-background-primary"), "#1a1b26");
    assert.equal(harness.styleProps.get("--color-text-info"), "#7aa2f7");
    const fontEl1 = harness.headChildren.find((c) => c.id === "host-fonts");
    assert.ok(fontEl1);
    assert.match(String(fontEl1.textContent), /HostSans/);

    // Switch to light theme omitting --color-text-info and --color-border-primary, updating fonts
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: {
        theme: "light",
        styles: {
          variables: {
            "--color-background-primary": "#fdf6e3",
            "--color-background-secondary": "#eee8d5",
          },
          css: {
            fonts: "@font-face { font-family: 'SolarizedSans'; src: local('Helvetica'); }",
          },
        },
      },
    });

    assert.equal(harness.attrs.get("data-theme"), "light");
    assert.equal(harness.docEl.style.colorScheme, "light");
    assert.equal(harness.styleProps.get("--color-background-primary"), "#fdf6e3");
    assert.equal(harness.styleProps.get("--color-background-secondary"), "#eee8d5");
    assert.equal(
      harness.styleProps.has("--color-text-info"),
      false,
      "stale variable must be removed",
    );
    assert.equal(
      harness.styleProps.has("--color-border-primary"),
      false,
      "stale variable must be removed",
    );
    assert.equal(harness.headChildren.filter((c) => c.id === "host-fonts").length, 1);
    assert.match(String(fontEl1.textContent), /SolarizedSans/);

    // Clearing fonts removes #host-fonts
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: {
        styles: {
          css: { fonts: "" },
        },
      },
    });
    assert.equal(harness.headChildren.filter((c) => c.id === "host-fonts").length, 0);

    // System preference change should not override explicit host theme
    harness.triggerSystemThemeChange(true);
    assert.equal(harness.attrs.get("data-theme"), "light");
  });

  it("resolves Antigravity preset and custom color seeds while letting explicit host variables win", () => {
    const harness = createSidebarHarness();

    // Apply Tokyo Night preset with strong contrast and an explicit host variable override
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: {
        theme: "dark",
        "com.google.antigravity/theme": {
          preset: "Tokyo Night",
          strongContrast: true,
          seeds: {
            primary: "#ff9e64",
            borderStrong: "rgba(255, 158, 100, 0.45)",
          },
        },
        styles: {
          variables: {
            "--color-background-primary": "#16161e",
          },
        },
      },
    });

    assert.equal(
      harness.styleProps.get("--color-background-primary"),
      "#16161e",
      "explicit host variable must win",
    );
    assert.equal(
      harness.styleProps.get("--color-background-secondary"),
      "#24283b",
      "preset card seed applied",
    );
    assert.equal(
      harness.styleProps.get("--color-background-inverse"),
      "#ff9e64",
      "custom primary seed applied",
    );
    assert.equal(harness.styleProps.get("--color-ring-primary"), "#ff9e64");
    assert.equal(harness.styleProps.get("--color-border-primary"), "rgba(255, 158, 100, 0.45)");
    assert.equal(harness.styleProps.get("--color-text-code"), "#bb9af7");

    // Switching back to Default clears preset-derived variables
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: {
        theme: "light",
        "com.google.antigravity/theme": {
          preset: "Default",
        },
        styles: {
          variables: {},
        },
      },
    });

    assert.equal(harness.attrs.get("data-theme"), "light");
    assert.equal(
      harness.styleProps.size,
      0,
      "all preset and previous host variables should be cleared",
    );
  });

  it("handles styles: null and styles.css: null without crashing and clears variables and host fonts", () => {
    const harness = createSidebarHarness();

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: {
        theme: "dark",
        styles: {
          variables: { "--color-background-primary": "#1a1b26" },
          css: { fonts: "@font-face { font-family: 'A'; src: local('Inter'); }" },
        },
      },
    });
    assert.equal(harness.styleProps.get("--color-background-primary"), "#1a1b26");
    assert.equal(harness.headChildren.filter((c) => c.id === "host-fonts").length, 1);

    // Clearing styles with null must clear variables & fonts without breaking subsequent updates
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: { styles: null },
    });
    assert.equal(harness.styleProps.size, 0);
    assert.equal(harness.headChildren.filter((c) => c.id === "host-fonts").length, 0);

    // Subsequent styles.css update must not throw TypeError
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: {
        styles: {
          css: { fonts: "@font-face { font-family: 'B'; src: local('Inter'); }" },
        },
      },
    });
    assert.equal(harness.headChildren.filter((c) => c.id === "host-fonts").length, 1);

    // Clearing styles.css with null removes #host-fonts
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: { styles: { css: null } },
    });
    assert.equal(harness.headChildren.filter((c) => c.id === "host-fonts").length, 0);
  });

  it("drops stale color/shadow host variables on theme polarity switch without styles.variables", () => {
    const harness = createSidebarHarness();

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: {
        theme: "dark",
        styles: {
          variables: {
            "--color-background-primary": "#0e0e0e",
            "--shadow-md": "0 6px 20px rgba(0, 0, 0, 0.5)",
            "--font-sans": "'CustomSans', sans-serif",
          },
        },
      },
    });
    assert.equal(harness.styleProps.get("--color-background-primary"), "#0e0e0e");

    // Switch polarity to light with Solarized Light preset and no styles.variables
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: {
        theme: "light",
        "com.google.antigravity/theme": { preset: "Solarized Light" },
      },
    });
    assert.equal(harness.attrs.get("data-theme"), "light");
    assert.equal(harness.styleProps.get("--color-background-primary"), "#fdf6e3");
    assert.equal(harness.styleProps.has("--shadow-md"), false, "stale dark shadow must be dropped");
    assert.equal(
      harness.styleProps.get("--font-sans"),
      "'CustomSans', sans-serif",
      "non-color variable retained",
    );
  });

  it("toggles data-contrast=strong for Default and built-in presets without emitting low-opacity border seed", () => {
    const harness = createSidebarHarness();

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: {
        theme: "dark",
        strongContrast: true,
        "com.google.antigravity/theme": { preset: "Tokyo Night", strongContrast: true },
      },
    });
    assert.equal(harness.attrs.get("data-contrast"), "strong");
    assert.equal(
      harness.styleProps.has("--color-border-primary"),
      false,
      "low-opacity preset border must not override strong contrast",
    );

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: {
        strongContrast: false,
        "com.google.antigravity/theme": { preset: "Tokyo Night", strongContrast: false },
      },
    });
    assert.equal(harness.attrs.has("data-contrast"), false);
    assert.ok(harness.styleProps.get("--color-border-primary"), "normal preset border restored");
  });

  it("ensures every built-in preset palette meets WCAG AA (>= 4.5:1) contrast", () => {
    const html = fs.readFileSync(SIDEBAR_HTML_PATH, "utf8");
    const match = html.match(/const ANTIGRAVITY_PRESET_SEEDS = (\{[\s\S]*?\n {2}\});/);
    const presetExpr = match?.[1];
    assert.ok(presetExpr, "expected ANTIGRAVITY_PRESET_SEEDS in ui/sidebar.html");
    type PresetPalette = {
      background: string;
      foreground: string;
      primary: string;
      primaryForeground: string;
      codeForeground: string;
      card: string;
      border: string;
      link: string;
      success: string;
      warning: string;
      error: string;
    };
    const presets = vm.runInNewContext(`(${presetExpr})`) as Record<
      string,
      Record<string, PresetPalette>
    >;

    const hexToRgb = (hex: string): [number, number, number] => {
      const n = Number.parseInt(hex.slice(1), 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    };
    const linearize = (v: number): number => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const luminance = ([r, g, b]: [number, number, number]): number =>
      0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
    const contrast = (a: [number, number, number], b: [number, number, number]) => {
      const l1 = luminance(a);
      const l2 = luminance(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const mixRgb = (
      a: [number, number, number],
      b: [number, number, number],
      weightA: number,
    ): [number, number, number] => [
      Math.round(a[0] * weightA + b[0] * (1 - weightA)),
      Math.round(a[1] * weightA + b[1] * (1 - weightA)),
      Math.round(a[2] * weightA + b[2] * (1 - weightA)),
    ];

    const failures: string[] = [];
    const textKeys = [
      "foreground",
      "link",
      "success",
      "warning",
      "error",
      "codeForeground",
    ] as const;
    for (const [mode, modePresets] of Object.entries(presets)) {
      for (const [name, p] of Object.entries(modePresets)) {
        const bg = hexToRgb(p.background);
        const card = hexToRgb(p.card);
        const fg = hexToRgb(p.foreground);
        const tertiary = mixRgb(bg, fg, 0.88);
        const primaryRgb = hexToRgb(p.primary);
        const selectedRow = mixRgb(primaryRgb, card, 0.1);
        const check = (
          label: string,
          fgHex: string,
          bgRgb: [number, number, number],
          minRatio = 4.5,
        ) => {
          const ratio = contrast(hexToRgb(fgHex), bgRgb);
          if (ratio < minRatio) {
            failures.push(
              `${mode}/${name} ${label} (${fgHex}): ${ratio.toFixed(2)}:1 < ${minRatio}:1`,
            );
          }
        };
        for (const key of textKeys) {
          check(`${key} on background`, p[key], bg);
          check(`${key} on card`, p[key], card);
        }
        check("codeForeground on tertiary", p.codeForeground, tertiary);
        check("primaryForeground on primary", p.primaryForeground, primaryRgb);
        check("foreground on selectedRow", p.foreground, selectedRow);
        check("primary icon on card", p.primary, card, 3.0);
        check("primary icon on selectedRow", p.primary, selectedRow, 3.0);
      }
    }
    assert.deepEqual(failures, [], `WCAG AA contrast failures:\n${failures.join("\n")}`);
  });
});

describe("sidebar unscoped conversation discovery & host lock-in", () => {
  it("auto-attaches sole conversation, hides switchConvBtn on same-ID host upgrade, and blocks detach", async () => {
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

    // Respond with a single available conversation -> triggers auto-attach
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
    assert.equal(switchBtn.style.display, "inline-flex");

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

    // Host upgrades the same conversation_id via tool-input -> must hide switchConvBtn immediately
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: { conversation_id: "conv-sole" } },
    });
    assert.equal(switchBtn.style.display, "none");

    // Clicking switchConvBtn while host-scoped must be a no-op
    const pollCountBefore = harness.postedMessages.length;
    for (const fn of switchBtn.listeners.get("click") ?? []) fn();
    assert.equal(harness.postedMessages.length, pollCountBefore);
    assert.equal(switchBtn.style.display, "none");
  });

  it("renders picker for multiple conversations and respects manual detach without re-auto-attaching", async () => {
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
        children: Array<{ children: Array<{ onclick?: () => void }> }>;
      }>;
    };
    const picker = stream.children.at(-1);
    assert.equal(picker?.className, "empty-picker");
    const convList = picker?.children[0];
    assert.equal(convList?.children.length, 2);

    // Click second conversation -> manually attaches and shows switchConvBtn
    convList?.children[1]?.onclick?.();
    await new Promise((r) => setImmediate(r));

    const switchBtn = harness.elementsById.get("switchConvBtn") as {
      style: Record<string, string>;
      listeners: Map<string, Array<() => void>>;
    };
    assert.equal(switchBtn.style.display, "inline-flex");
    const p2 = getLastPoll();
    assert.equal(p2?.params.arguments.conversation_id, "conv-b");

    // Resolve p2 then manually detach -> userDetached prevents re-auto-attaching even with 1 conv
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: p2?.id,
      result: {
        structuredContent: {
          conversation_id: "conv-b",
          workers: [],
          active_worker_id: null,
          events: [],
          pending_permissions: [],
          next_seq: 0,
          main_messages: [],
        },
      },
    });
    await new Promise((r) => setImmediate(r));

    for (const fn of switchBtn.listeners.get("click") ?? []) fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(switchBtn.style.display, "none");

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

    // Must remain detached (showing picker) instead of re-auto-attaching
    assert.equal(switchBtn.style.display, "none");
    assert.equal(getLastPoll()?.id, p3?.id);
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
});
