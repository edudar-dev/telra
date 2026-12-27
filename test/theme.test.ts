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
    const el: Record<string, unknown> = {
      tagName: tag.toUpperCase(),
      id: "",
      textContent: "",
      innerHTML: "",
      value: "",
      disabled: false,
      style: {},
      dataset: {},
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
      addEventListener: () => {},
      setAttribute: () => {},
      removeAttribute: () => {},
      getAttribute: () => null,
      appendChild: () => {},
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
