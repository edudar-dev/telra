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
      disabled: false,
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
      setAttribute: (k: string, v: string) => {
        elAttrs.set(k, String(v));
      },
      removeAttribute: (k: string) => {
        elAttrs.delete(k);
      },
      getAttribute: (k: string) => elAttrs.get(k) ?? null,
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
      if (id === "host-fonts" || id === "tether-web-fonts") return null;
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
    assert.match(html, /\.model-trigger\[aria-expanded="true"\]\s*\{[^}]*var\(--bg-tertiary\)/s);
    assert.match(html, /\.perm-trigger\[aria-expanded="true"\]\s*\{[^}]*var\(--bg-tertiary\)/s);
    assert.doesNotMatch(html, /\.popover-row\.selected\s*\{/);
    assert.match(
      html,
      /\.popover-row:hover,\s*\.popover-row\.hovered\s*\{[^}]*var\(--bg-tertiary\)/s,
    );
    assert.match(html, /\.perm-opt\.selected\s*\{[^}]*background:\s*transparent/s);
    assert.match(html, /\.popover-check\s*\{[^}]*var\(--text-primary\)/s);
    assert.match(html, /\.perm-opt-check\s*\{[^}]*var\(--text-primary\)/s);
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

  it("styles peer messages by lifecycle status and shows agent names with IDs only on duplicates", async () => {
    const html = fs.readFileSync(SIDEBAR_HTML_PATH, "utf8");
    assert.doesNotMatch(html, /\.msg-card\.peer\s*\{[^}]*var\(--accent-bg\)/s);
    assert.match(html, /\.msg-card\.peer\.peer-queued\s*\{[^}]*var\(--warning-bg\)/s);
    assert.match(html, /\.msg-card\.peer\.peer-delivered\s*\{[^}]*var\(--success-bg\)/s);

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

    const sendWorkersAndEvents = (
      workers: Array<Record<string, unknown>>,
      events: Array<Record<string, unknown>>,
      nextSeq: number,
    ) => {
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          structuredContent: {
            conversation_id: "conv-peer",
            workers,
            active_worker_id: "w-1",
            events,
            pending_permissions: [],
            next_seq: nextSeq,
          },
        },
      });
    };

    // Unique names: show agent names without IDs
    sendWorkersAndEvents(
      [
        {
          worker_id: "w-1",
          name: "test-writer",
          status: "idle",
          model: "gemini-neon",
          thought_level: "medium",
          mode: "auto",
          last_seq: 3,
        },
        {
          worker_id: "w-2",
          name: "perf-profiler",
          status: "running",
          model: "gemini-carbon",
          thought_level: "medium",
          mode: "auto",
          last_seq: 1,
        },
      ],
      [
        {
          seq: 1,
          type: "peer_message",
          sender: "w-1",
          recipient: "w-2",
          status: "sent",
          text: "first",
        },
        {
          seq: 2,
          type: "peer_message",
          sender: "w-2",
          recipient: "w-1",
          status: "queued",
          text: "second",
        },
        {
          seq: 3,
          type: "peer_message",
          sender: "w-2",
          recipient: "w-1",
          status: "delivered",
          text: "third",
        },
      ],
      3,
    );

    const stream = harness.elementsById.get("stream") as {
      children: Array<{ children: Array<{ className: string; innerHTML: string }> }>;
    };
    const cards1 = stream.children[0]?.children ?? [];
    assert.equal(cards1.length, 3);
    assert.equal(cards1[0]?.className, "msg-card peer peer-sent");
    assert.match(cards1[0]?.innerHTML ?? "", /test-writer → perf-profiler/);
    assert.doesNotMatch(cards1[0]?.innerHTML ?? "", /w-1|w-2/);
    assert.equal(cards1[1]?.className, "msg-card peer peer-queued");
    assert.match(cards1[1]?.innerHTML ?? "", /perf-profiler → test-writer/);
    assert.equal(cards1[2]?.className, "msg-card peer peer-delivered");

    // Duplicate name added for "test-writer": append IDs only for duplicated names
    sendWorkersAndEvents(
      [
        {
          worker_id: "w-1",
          name: "test-writer",
          status: "idle",
          model: "gemini-neon",
          thought_level: "medium",
          mode: "auto",
          last_seq: 3,
        },
        {
          worker_id: "w-2",
          name: "perf-profiler",
          status: "running",
          model: "gemini-carbon",
          thought_level: "medium",
          mode: "auto",
          last_seq: 1,
        },
        {
          worker_id: "w-3",
          name: "test-writer",
          status: "idle",
          model: "gemini-neon",
          thought_level: "medium",
          mode: "auto",
          last_seq: 1,
        },
      ],
      [],
      3,
    );

    const cards2 = stream.children[0]?.children ?? [];
    assert.match(cards2[0]?.innerHTML ?? "", /test-writer \(w-1\) → perf-profiler/);
    assert.doesNotMatch(cards2[0]?.innerHTML ?? "", /perf-profiler \(w-2\)/);
  });

  it("renders inline file references and file:// links as native-style chips while leaving plain code untouched", async () => {
    const html = fs.readFileSync(SIDEBAR_HTML_PATH, "utf8");
    assert.match(html, /\.file-ref\s*\{[^}]*color:\s*var\(--file-ref-fg\)/s);
    assert.match(html, /\.file-ref\s*\{[^}]*font-family:\s*var\(--font\)/s);
    assert.match(html, /\.file-ref\s*\{[^}]*background:\s*transparent/s);
    assert.match(html, /\.file-ref\s*\{[^}]*border:\s*none/s);
    assert.match(html, /\.file-ref:hover,[\s\S]*?background:\s*var\(--bg-tertiary\)/);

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

    const md = [
      "Added 3 regression tests in `test/workers.test.ts` and updated [sidebar.html](file:///workspace/tether/ui/sidebar.html) (`ui/sidebar.html:42`).",
      "",
      "- All **14 tests** pass in `1.38s` and `foo.bar()` stays code",
      "",
      "```ts",
      "const p = `test/workers.test.ts`;",
      "```",
    ].join("\n");

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-fileref",
          workers: [
            {
              worker_id: "w-1",
              name: "test-writer",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              cwd: "/workspace/tether",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-1",
          events: [{ seq: 1, type: "assistant_chunk", text: md }],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

    const stream = harness.elementsById.get("stream") as {
      children: Array<{ children: Array<{ className: string; innerHTML: string }> }>;
      listeners: Map<string, Array<(...args: unknown[]) => void>>;
    };
    const msg = stream.children[0]?.children[0];
    assert.equal(msg?.className, "msg-assistant md");
    const rendered = msg?.innerHTML ?? "";

    // Inline code file path resolves against worker.cwd and renders as an <a> link with TS icon
    assert.match(
      rendered,
      /<a class="file-ref" href="file:\/\/\/workspace\/tether\/test\/workers\.test\.ts" title="\/workspace\/tether\/test\/workers\.test\.ts"[^>]*>.*?TS.*?<span class="file-ref-name">workers\.test\.ts<\/span><\/a>/,
    );
    // file:// markdown link renders as an <a> link with orange HTML icon
    assert.match(
      rendered,
      /<a class="file-ref" href="file:\/\/\/workspace\/tether\/ui\/sidebar\.html" title="\/workspace\/tether\/ui\/sidebar\.html"[^>]*>.*?#e44d26.*?<span class="file-ref-name">sidebar\.html<\/span><\/a>/,
    );
    // Line suffix is preserved in both href (#L42) and visible chip label
    assert.match(
      rendered,
      /<a class="file-ref" href="file:\/\/\/workspace\/tether\/ui\/sidebar\.html#L42" title="\/workspace\/tether\/ui\/sidebar\.html:42"[^>]*>.*?<span class="file-ref-name">sidebar\.html<\/span><span class="file-ref-line">:42<\/span><\/a>/,
    );
    // Non-file inline code remains plain <code>
    assert.match(rendered, /<code>1\.38s<\/code>/);
    assert.match(rendered, /<code>foo\.bar\(\)<\/code>/);
    // Fenced code block contents are not turned into file-ref chips
    assert.match(rendered, /<pre><code>const p = `test\/workers\.test\.ts`;\n<\/code><\/pre>/);

    // Clicking a file-ref link sends ui/open-link to the host
    const clickHandlers = stream.listeners.get("click") ?? [];
    assert.ok(clickHandlers.length > 0);
    let prevented = false;
    const fakeAnchor = {
      getAttribute(name: string) {
        if (name === "data-file-href" || name === "href") {
          return "file:///workspace/tether/test/workers.test.ts";
        }
        return null;
      },
    };
    for (const fn of clickHandlers) {
      fn({
        target: {
          closest(selector: string) {
            return selector === "a.file-ref" ? fakeAnchor : null;
          },
        },
        preventDefault() {
          prevented = true;
        },
      });
    }
    assert.equal(prevented, true);
    const openLinkReq = harness.postedMessages.find(
      (m): m is { method: string; params: { url: string } } =>
        typeof m === "object" && m !== null && (m as { method?: string }).method === "ui/open-link",
    );
    assert.equal(openLinkReq?.params.url, "file:///workspace/tether/test/workers.test.ts");
  });

  it("decodes percent-encoded file:// URLs and preserves Windows drive letters without double-encoding", async () => {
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
      result: { hostCapabilities: { openLink: {} }, hostContext: { theme: "dark" } },
    });
    await new Promise((r) => setImmediate(r));

    const md =
      "See [app.ts](file:///workspace/My%20App/app.ts) and [win.ts](file:///C:/repo/win.ts).";
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-fileref-enc",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              cwd: "/workspace/tether",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-1",
          events: [{ seq: 1, type: "assistant_chunk", text: md }],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

    const stream = harness.elementsById.get("stream") as {
      children: Array<{ children: Array<{ innerHTML: string }> }>;
    };
    const rendered = stream.children[0]?.children[0]?.innerHTML ?? "";
    assert.match(rendered, /href="file:\/\/\/workspace\/My%20App\/app\.ts"/);
    assert.doesNotMatch(rendered, /%2520/);
    assert.match(rendered, /href="file:\/\/\/C:\/repo\/win\.ts"/);
    assert.doesNotMatch(rendered, /C%3A/);
  });

  it("renders all 4 CLI permission modes matching the app style without 'From settings'", async () => {
    const html = fs.readFileSync(SIDEBAR_HTML_PATH, "utf8");
    assert.doesNotMatch(html, /From settings/);
    assert.match(html, /\.perm-opt\.selected\s*\{[^}]*background:\s*transparent/s);
    assert.match(html, /\.perm-opt\s*\{[^}]*border:\s*none/s);
    assert.match(html, /\.composer-actions\s*\{[^}]*position:\s*relative/s);
    assert.doesNotMatch(html, /\.config-bar\s*\{[^}]*position:\s*relative/s);
    assert.match(html, /\.perm-popover\s*\{[^}]*max-width:\s*100%/s);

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
      result: {
        protocolVersion: "2026-01-26",
        hostCapabilities: {},
        hostContext: { theme: "dark" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-perms",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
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

    const permPickerBtn = harness.elementsById.get("permPickerBtn") as {
      listeners: Map<string, Array<(...args: unknown[]) => void>>;
    };
    const permPopover = harness.elementsById.get("permPopover") as {
      classList: { contains: (c: string) => boolean };
      children: Array<{
        className: string;
        innerHTML: string;
        onclick?: (e: { stopPropagation: () => void }) => void;
      }>;
    };

    for (const fn of permPickerBtn.listeners.get("click") ?? []) {
      fn({ stopPropagation() {} });
    }
    assert.equal(permPopover.classList.contains("open"), true);
    assert.equal(permPopover.children.length, 4);

    const labels = permPopover.children.map((c) => {
      const m = c.innerHTML.match(/<span class="perm-opt-title">([^<]+)<\/span>/);
      return m?.[1];
    });
    assert.deepEqual(labels, ["Request Review", "Accept Edits", "Auto", "Turbo"]);

    // Auto (index 2) is selected with checkmark; no "From settings" badge anywhere
    assert.equal(permPopover.children[2]?.className, "perm-opt selected");
    assert.match(permPopover.children[2]?.innerHTML ?? "", /popover-check/);
    for (const row of permPopover.children) {
      assert.doesNotMatch(row.innerHTML, /From settings/);
    }

    // Selecting Turbo sends mode: "always-proceed" (not "accept-edits")
    permPopover.children[3]?.onclick?.({ stopPropagation() {} });
    assert.equal(permPopover.classList.contains("open"), false);
    const setCfgReq = harness.postedMessages.find(
      (m): m is { method: string; params: { name: string; arguments: { mode?: string } } } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "tools/call" &&
        (m as { params?: { name?: string } }).params?.name === "set_worker_config",
    );
    assert.equal(setCfgReq?.params.arguments.mode, "always-proceed");
  });

  it("derives inline code accent and file-ref color from host SEP-1865 tokens and binds typography variables", () => {
    const html = fs.readFileSync(SIDEBAR_HTML_PATH, "utf8");
    assert.match(
      html,
      /--code-fg:\s*var\(--color-text-code,\s*color-mix\(in oklab,\s*var\(--accent\)/,
    );
    assert.match(html, /--file-ref-fg:\s*var\(--color-text-link,\s*var\(--color-text-info,/);
    assert.match(html, /--text-md:\s*var\(--font-text-md-size,/);
    assert.match(html, /--text-md-lh:\s*var\(--font-text-md-line-height,/);
    assert.match(html, /--fw-semibold:\s*var\(--font-weight-semibold,/);
    assert.match(
      html,
      /\.msg-card\.user\s*\{[^}]*align-self:\s*flex-end[^}]*border-radius:\s*18px/s,
    );
    assert.match(html, /function ensureWebFonts\(/);
    assert.match(html, /--font:\s*var\(--font-sans,\s*"Google Sans"/);
    assert.match(html, /--mono:\s*var\(--font-mono,\s*"Google Sans Code"/);
  });

  it("manages #tether-web-fonts dynamically across host fonts and variable updates", async () => {
    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);

    const getFontLinks = () => harness.headChildren.filter((c) => c.id === "tether-web-fonts");
    const sendContext = (hostContext: Record<string, unknown>) => {
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: hostContext,
      });
    };

    // Default init without host font CSS or variables loads Google Sans + Google Sans Code
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: {
        hostCapabilities: {},
        hostContext: { theme: "dark", styles: { variables: {} } },
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(getFontLinks().length, 1);
    const initialHref = String(
      (getFontLinks()[0] as { getAttribute: (k: string) => string }).getAttribute("href"),
    );
    assert.match(initialHref, /^https:\/\/fonts\.googleapis\.com\/css2\?/);
    const initialParams = new URL(initialHref).searchParams.getAll("family");
    assert.deepEqual(initialParams, [
      "Google Sans:wght@400;500;600;700",
      "Google Sans Code:wght@400;500;600",
    ]);

    // Whitespace-only and non-string font variables still fall back to defaults
    sendContext({
      styles: { variables: { "--font-sans": "   ", "--font-mono": 42 } },
    });
    assert.equal(getFontLinks().length, 1);
    const fallbackHref = String(
      (getFontLinks()[0] as { getAttribute: (k: string) => string }).getAttribute("href"),
    );
    assert.deepEqual(new URL(fallbackHref).searchParams.getAll("family"), [
      "Google Sans:wght@400;500;600;700",
      "Google Sans Code:wght@400;500;600",
    ]);

    // "Google Sans Flex" loads Google Sans Flex (not Google Sans) in place without duplicating
    sendContext({
      styles: {
        variables: {
          "--font-sans": '"Google Sans Flex", system-ui',
          "--font-mono": '"JetBrains Mono", monospace',
        },
      },
    });
    assert.equal(getFontLinks().length, 1);
    const flexHref = String(
      (getFontLinks()[0] as { getAttribute: (k: string) => string }).getAttribute("href"),
    );
    assert.deepEqual(new URL(flexHref).searchParams.getAll("family"), [
      "Google Sans Flex:wght@400;500;600;700",
    ]);

    // Exact "Inter" matches, while "Inter Tight" does not
    sendContext({
      styles: {
        variables: {
          "--font-sans": '"Inter", sans-serif',
          "--font-mono": '"Menlo", monospace',
        },
      },
    });
    assert.equal(getFontLinks().length, 1);
    const interHref = String(
      (getFontLinks()[0] as { getAttribute: (k: string) => string }).getAttribute("href"),
    );
    assert.deepEqual(new URL(interHref).searchParams.getAll("family"), [
      "Inter:wght@400;500;600;700",
    ]);

    sendContext({
      styles: {
        variables: {
          "--font-sans": '"Inter Tight", sans-serif',
          "--font-mono": '"Menlo", monospace',
        },
      },
    });
    assert.equal(getFontLinks().length, 0);

    // Re-adding default styles creates #tether-web-fonts, and adding host CSS fonts removes it
    sendContext({ styles: { variables: {} } });
    assert.equal(getFontLinks().length, 1);
    sendContext({
      styles: {
        css: { fonts: "@font-face { font-family: 'Host'; src: local('Arial'); }" },
      },
    });
    assert.equal(getFontLinks().length, 0);
  });

  it("renders multi-row GFM markdown tables with file-ref chips and inline code in tbody", async () => {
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
      result: {
        protocolVersion: "2026-01-26",
        hostCapabilities: {},
        hostContext: { theme: "dark" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const md = [
      "| Suite | File | Tests | Duration |",
      "| --- | --- | --- | --- |",
      "| Theme & preset matching | `test/theme.test.ts` | 7 | `12ms` |",
      "| State machine | `test/workers.test.ts` | 5 | `480ms` |",
      "No test exceeds `600ms`.",
    ].join("\n");

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-table",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              cwd: "/workspace/tether",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-1",
          events: [{ seq: 1, type: "assistant_chunk", text: md }],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

    const stream = harness.elementsById.get("stream") as {
      children: Array<{ children: Array<{ className: string; innerHTML: string }> }>;
    };
    const rendered = stream.children[0]?.children[0]?.innerHTML ?? "";
    assert.match(
      rendered,
      /<table><thead><tr><th>Suite<\/th><th>File<\/th><th>Tests<\/th><th>Duration<\/th><\/tr><\/thead><tbody><tr><td>Theme &amp; preset matching<\/td><td><a class="file-ref"[^>]*>.*?theme\.test\.ts.*?<\/a><\/td><td>7<\/td><td><code>12ms<\/code><\/td><\/tr><tr><td>State machine<\/td><td><a class="file-ref"[^>]*>.*?workers\.test\.ts.*?<\/a><\/td><td>5<\/td><td><code>480ms<\/code><\/td><\/tr><\/tbody><\/table>/,
    );
    assert.match(rendered, /<p>No test exceeds <code>600ms<\/code>\.<\/p>/);
  });
});

describe("Sidebar tab close button", () => {
  it("removes trailing #closeWorkerBtn from sidebar markup", () => {
    const html = fs.readFileSync(SIDEBAR_HTML_PATH, "utf8");
    assert.doesNotMatch(html, /id="closeWorkerBtn"/);
    assert.doesNotMatch(html, /closeActiveWorker/);
  });

  it("renders per-tab sibling close buttons and excludes closed workers", async () => {
    const harness = createSidebarHarness();
    const initMsg = harness.postedMessages[0] as { id: number };
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initMsg.id,
      result: {
        hostCapabilities: {},
        hostContext: { theme: "dark" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-tabs",
          workers: [
            {
              worker_id: "w-1",
              name: "alpha",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              cwd: "/w",
              last_seq: 1,
            },
            {
              worker_id: "w-2",
              name: "beta",
              status: "closed",
              model: "gemini-neon",
              thought_level: "low",
              mode: "auto",
              cwd: "/w",
              last_seq: 1,
            },
            {
              worker_id: "w-3",
              name: "gamma",
              status: "running",
              model: "gemini-neon",
              thought_level: "high",
              mode: "auto",
              cwd: "/w",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-2",
          events: [],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

    const switcher = harness.elementsById.get("switcher") as {
      children: Array<{
        tagName: string;
        className: string;
        dataset: Record<string, string>;
        children: Array<{
          tagName: string;
          className: string;
          textContent: string;
          getAttribute: (k: string) => string | null;
          onclick?: (e: { stopPropagation: () => void }) => void;
        }>;
      }>;
    };

    assert.equal(switcher.children.length, 2);
    assert.deepEqual(
      switcher.children.map((tab) => tab.dataset.workerId),
      ["w-1", "w-3"],
    );
    const [firstTab, secondTab] = switcher.children;
    assert.ok(firstTab && secondTab);
    assert.equal(firstTab.tagName, "DIV");
    assert.ok(firstTab.className.includes("active"));
    assert.equal(firstTab.children[0]?.className, "pill-select");
    assert.equal(firstTab.children[0]?.getAttribute("aria-current"), "true");
    assert.equal(secondTab.children[0]?.getAttribute("aria-current"), null);
    assert.equal(firstTab.children[1]?.className, "pill-close");
    assert.equal(firstTab.children[1]?.getAttribute("aria-label"), "Close alpha");
    assert.equal(secondTab.children[1]?.getAttribute("aria-label"), "Close gamma");
  });

  it("closes the clicked worker, stops propagation, and falls back when active is closed", async () => {
    const harness = createSidebarHarness();
    const initMsg = harness.postedMessages[0] as { id: number };
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initMsg.id,
      result: {
        hostCapabilities: {},
        hostContext: { theme: "dark" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-close",
          workers: [
            {
              worker_id: "w-1",
              name: "alpha",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              cwd: "/w",
              last_seq: 1,
            },
            {
              worker_id: "w-2",
              name: "beta",
              status: "idle",
              model: "gemini-neon",
              thought_level: "low",
              mode: "auto",
              cwd: "/w",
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

    const switcher = harness.elementsById.get("switcher") as {
      children: Array<{
        className: string;
        dataset: Record<string, string>;
        children: Array<{
          className: string;
          onclick?: (e: { stopPropagation: () => void }) => void;
        }>;
      }>;
    };

    let stopped = false;
    const beforeLen = harness.postedMessages.length;
    const firstCloseBtn = switcher.children[0]?.children[1];
    assert.ok(firstCloseBtn?.onclick);
    firstCloseBtn.onclick({
      stopPropagation: () => {
        stopped = true;
      },
    });
    assert.equal(stopped, true);

    const closeReq = harness.postedMessages
      .slice(beforeLen)
      .find(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          (m as { method?: string; params?: { name?: string } }).method === "tools/call" &&
          (m as { params?: { name?: string } }).params?.name === "close_worker",
      ) as { id: number; params: { arguments: { worker_id: string } } } | undefined;
    assert.ok(closeReq, "expected close_worker RPC call");
    assert.equal(closeReq.params.arguments.worker_id, "w-1");

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: closeReq.id,
      result: { structuredContent: { worker_id: "w-1", status: "closed" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(switcher.children.length, 1);
    const remainingTab = switcher.children[0];
    assert.ok(remainingTab);
    assert.equal(remainingTab.dataset.workerId, "w-2");
    assert.ok(remainingTab.className.includes("active"));

    const beforeSecondLen = harness.postedMessages.length;
    const secondCloseBtn = remainingTab.children[1];
    assert.ok(secondCloseBtn?.onclick);
    secondCloseBtn.onclick({ stopPropagation: () => {} });
    const closeReq2 = harness.postedMessages
      .slice(beforeSecondLen)
      .find(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          (m as { method?: string; params?: { name?: string } }).method === "tools/call" &&
          (m as { params?: { name?: string } }).params?.name === "close_worker",
      ) as { id: number; params: { arguments: { worker_id: string } } } | undefined;
    assert.ok(closeReq2, "expected second close_worker RPC call");
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: closeReq2.id,
      result: { structuredContent: { worker_id: "w-2", status: "closed" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(switcher.children.length, 1);
    assert.equal(
      (switcher.children[0] as unknown as { textContent: string }).textContent,
      "Tether",
    );
  });

  it("closes a non-active worker tab without switching active selection", async () => {
    const harness = createSidebarHarness();
    const initMsg = harness.postedMessages[0] as { id: number };
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initMsg.id,
      result: {
        hostCapabilities: {},
        hostContext: { theme: "dark" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-inactive-close",
          workers: [
            {
              worker_id: "w-1",
              name: "alpha",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              cwd: "/w",
              last_seq: 1,
            },
            {
              worker_id: "w-2",
              name: "beta",
              status: "idle",
              model: "gemini-neon",
              thought_level: "low",
              mode: "auto",
              cwd: "/w",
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

    const switcher = harness.elementsById.get("switcher") as {
      children: Array<{
        className: string;
        dataset: Record<string, string>;
        children: Array<{
          className: string;
          getAttribute: (k: string) => string | null;
          onclick?: (e: { stopPropagation: () => void }) => void;
        }>;
      }>;
    };

    const beforeLen = harness.postedMessages.length;
    const secondCloseBtn = switcher.children[1]?.children[1];
    assert.ok(secondCloseBtn?.onclick);
    let stopped = false;
    secondCloseBtn.onclick({
      stopPropagation: () => {
        stopped = true;
      },
    });
    assert.equal(stopped, true);

    const closeReq = harness.postedMessages
      .slice(beforeLen)
      .find(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          (m as { method?: string; params?: { name?: string } }).method === "tools/call" &&
          (m as { params?: { name?: string } }).params?.name === "close_worker",
      ) as { id: number; params: { arguments: { worker_id: string } } } | undefined;
    assert.ok(closeReq, "expected close_worker RPC call");
    assert.equal(closeReq.params.arguments.worker_id, "w-2");

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: closeReq.id,
      result: { structuredContent: { worker_id: "w-2", status: "closed" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(switcher.children.length, 1);
    assert.equal(switcher.children[0]?.dataset.workerId, "w-1");
    assert.ok(switcher.children[0]?.className.includes("active"));
    assert.equal(switcher.children[0]?.children[0]?.getAttribute("aria-current"), "true");
  });

  it("ignores events and next_seq when poll returns a closed active_worker_id", async () => {
    const harness = createSidebarHarness();
    const initMsg = harness.postedMessages[0] as { id: number };
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initMsg.id,
      result: {
        hostCapabilities: {},
        hostContext: { theme: "dark" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const initialPoll = harness.postedMessages.find(
      (m) =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string; params?: { name?: string } }).method === "tools/call" &&
        (m as { params?: { name?: string } }).params?.name === "poll_events",
    ) as { id: number } | undefined;
    if (initialPoll) {
      harness.sendFromHost({
        jsonrpc: "2.0",
        id: initialPoll.id,
        result: { structuredContent: { workers: [], events: [], pending_permissions: [] } },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const beforeLen = harness.postedMessages.length;
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-closed-poll",
          workers: [
            {
              worker_id: "w-closed",
              name: "old",
              status: "closed",
              model: "gemini-neon",
              thought_level: "low",
              mode: "auto",
              cwd: "/w",
              last_seq: 99,
            },
            {
              worker_id: "w-open",
              name: "live",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              cwd: "/w",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-closed",
          events: [{ seq: 99, type: "assistant_chunk", text: "STALE_CLOSED_TEXT" }],
          pending_permissions: [
            { request_id: "p-1", tool_call_id: "t-1", title: "Stale perm", options: [], ts: "" },
          ],
          next_seq: 99,
        },
      },
    });

    const stream = harness.elementsById.get("stream") as {
      children: Array<{ innerHTML?: string; textContent?: string }>;
    };
    const serialized = JSON.stringify(stream.children);
    assert.ok(!serialized.includes("STALE_CLOSED_TEXT"));
    assert.ok(!serialized.includes("Stale perm"));

    const pollReq = harness.postedMessages
      .slice(beforeLen)
      .find(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          (m as { method?: string; params?: { name?: string } }).method === "tools/call" &&
          (m as { params?: { name?: string } }).params?.name === "poll_events",
      ) as { params: { arguments: { worker_id?: string; since_seq?: number } } } | undefined;
    assert.ok(pollReq, "expected immediate poll_events for fallback open worker");
    assert.equal(pollReq.params.arguments.worker_id, "w-open");
    assert.equal(pollReq.params.arguments.since_seq, 0);
  });
});
