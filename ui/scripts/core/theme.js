const appliedHostStyleKeys = new Set();
const codexTheme = typeof APP_HOST !== "undefined" && APP_HOST === "codex";
if (codexTheme) document.documentElement.setAttribute("data-host", "codex");
let hostThemeExplicit = false;

export const ANTIGRAVITY_PRESET_SEEDS = {
  dark: {
    "catppuccin": { background: "#1e1e2e", foreground: "#cdd6f4", primary: "#cba6f7", primaryForeground: "#11111b", codeForeground: "#f5c2e7", card: "#24273a", border: "rgba(205, 214, 244, 0.14)", link: "#89b4fa", success: "#a6e3a1", warning: "#f9e2af", error: "#f38ba8" },
    "everforest": { background: "#2d353b", foreground: "#d3c6aa", primary: "#a7c080", primaryForeground: "#232a2e", codeForeground: "#83c092", card: "#343f44", border: "rgba(211, 198, 170, 0.16)", link: "#7fbbb3", success: "#a7c080", warning: "#dbbc7f", error: "#ee8c8e" },
    "gruvbox material": { background: "#282828", foreground: "#d4be98", primary: "#d8a657", primaryForeground: "#1d2021", codeForeground: "#a9b665", card: "#32302f", border: "rgba(212, 190, 152, 0.16)", link: "#89b482", success: "#a9b665", warning: "#d8a657", error: "#f07c74" },
    "dracula": { background: "#282a36", foreground: "#f8f8f2", primary: "#bd93f9", primaryForeground: "#1e1f29", codeForeground: "#ff92d0", card: "#303341", border: "rgba(248, 248, 242, 0.15)", link: "#8be9fd", success: "#50fa7b", warning: "#f1fa8c", error: "#ff7b7b" },
    "monokai": { background: "#272822", foreground: "#f8f8f2", primary: "#a6e22e", primaryForeground: "#1e1f1c", codeForeground: "#ff85b3", card: "#30312a", border: "rgba(248, 248, 242, 0.15)", link: "#66d9ef", success: "#a6e22e", warning: "#e6db74", error: "#ff669d" },
    "nord": { background: "#2e3440", foreground: "#eceff4", primary: "#88c0d0", primaryForeground: "#242933", codeForeground: "#9fd0cf", card: "#3b4252", border: "rgba(236, 239, 244, 0.15)", link: "#88c0d0", success: "#a3be8c", warning: "#ebcb8b", error: "#f0a1a8" },
    "one dark pro": { background: "#282c34", foreground: "#abb2bf", primary: "#61afef", primaryForeground: "#1e222a", codeForeground: "#d193e6", card: "#2f343e", border: "rgba(171, 178, 191, 0.16)", link: "#61afef", success: "#98c379", warning: "#e5c07b", error: "#eb838c" },
    "solarized dark": { background: "#002b36", foreground: "#a6b3b3", primary: "#58ace8", primaryForeground: "#002b36", codeForeground: "#35bdb3", card: "#073642", border: "rgba(147, 161, 161, 0.2)", link: "#58ace8", success: "#a5bf15", warning: "#d9a404", error: "#f27977" },
    "tokyo night": { background: "#1a1b26", foreground: "#c0caf5", primary: "#7aa2f7", primaryForeground: "#15161e", codeForeground: "#bb9af7", card: "#24283b", border: "rgba(192, 202, 245, 0.15)", link: "#7dcfff", success: "#9ece6a", warning: "#e0af68", error: "#f7768e" },
    "vesper": { background: "#101010", foreground: "#e4e4e4", primary: "#ffc799", primaryForeground: "#101010", codeForeground: "#ffc799", card: "#181818", border: "rgba(228, 228, 228, 0.13)", link: "#6a9fcb", success: "#99ffe4", warning: "#ffc799", error: "#ff8080" },
  },
  light: {
    "catppuccin": { background: "#eff1f5", foreground: "#4c4f69", primary: "#8839ef", primaryForeground: "#ffffff", codeForeground: "#9d2f7f", card: "#e6e9ef", border: "rgba(76, 79, 105, 0.16)", link: "#1a56d6", success: "#256d1b", warning: "#8d5500", error: "#c20e35" },
    "everforest": { background: "#fdf6e3", foreground: "#505d64", primary: "#526600", primaryForeground: "#ffffff", codeForeground: "#1c6d4e", card: "#f4f0d9", border: "rgba(80, 93, 100, 0.18)", link: "#22658d", success: "#4c6100", warning: "#825c00", error: "#bd2a27" },
    "gruvbox material": { background: "#fbf1c7", foreground: "#5c4030", primary: "#8a5607", primaryForeground: "#fbf1c7", codeForeground: "#4f591f", card: "#f2e5bc", border: "rgba(92, 64, 48, 0.18)", link: "#325860", success: "#4f591f", warning: "#855206", error: "#a83333" },
    "one light": { background: "#fafafa", foreground: "#383a42", primary: "#285fd6", primaryForeground: "#ffffff", codeForeground: "#932091", card: "#f0f0f1", border: "rgba(56, 58, 66, 0.14)", link: "#285fd6", success: "#2c732b", warning: "#875c00", error: "#c73427" },
    "solarized light": { background: "#fdf6e3", foreground: "#4e6268", primary: "#1a6ba6", primaryForeground: "#fdf6e3", codeForeground: "#176a64", card: "#eee8d5", border: "rgba(78, 98, 104, 0.2)", link: "#1a6ba6", success: "#516600", warning: "#7d5e00", error: "#bd2523" },
  },
};

export const CONVERSATION_WIDTH_LEVELS = ["narrow", "default", "wide", "fill"];

export function normalizeConversationWidth(raw) {
  if (typeof raw !== "string") return "";
  const key = raw.trim().toLowerCase();
  return CONVERSATION_WIDTH_LEVELS.includes(key) ? key : "";
}

export function resolveSubagentConversationWidth(mainWidth) {
  const normalized = normalizeConversationWidth(mainWidth);
  if (!normalized) return "";
  const idx = CONVERSATION_WIDTH_LEVELS.indexOf(normalized);
  return CONVERSATION_WIDTH_LEVELS[Math.max(0, idx - 1)];
}

export function extractConversationWidth(ctx) {
  if (!ctx || typeof ctx !== "object") return "";
  const extTheme =
    ctx["com.google.antigravity/theme"] && typeof ctx["com.google.antigravity/theme"] === "object"
      ? ctx["com.google.antigravity/theme"]
      : null;
  const extLayout =
    ctx["com.google.antigravity/layout"] && typeof ctx["com.google.antigravity/layout"] === "object"
      ? ctx["com.google.antigravity/layout"]
      : null;
  const candidates = [
    ctx["com.google.antigravity/conversationWidth"],
    ctx["com.google.antigravity/conversation_width"],
    extLayout && (extLayout.conversationWidth ?? extLayout.conversation_width ?? extLayout.width),
    extTheme && (extTheme.conversationWidth ?? extTheme.conversation_width),
    ctx.conversationWidth,
    ctx.conversation_width,
    ctx.styles &&
    typeof ctx.styles === "object" &&
    ctx.styles.variables &&
    typeof ctx.styles.variables === "object"
      ? ctx.styles.variables["--conversation-width"]
      : undefined,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeConversationWidth(candidate);
    if (normalized) return normalized;
  }
  return "";
}

export function normalizeColorSeed(val) {
  if (typeof val !== "string") return "";
  const trimmed = val.trim();
  return trimmed ? trimmed : "";
}

export function isStrongContrastEnabled(ctx) {
  const ext = ctx && typeof ctx["com.google.antigravity/theme"] === "object"
    ? ctx["com.google.antigravity/theme"]
    : null;
  return Boolean(
    (ext && (ext.strongContrast || ext.contrast === "strong" || ext.contrast === "high"))
    || (ctx && (ctx.strongContrast || ctx.contrast === "strong" || ctx.contrast === "high"))
  );
}

export function resolveThemeSeeds(ctx, mode, strongContrast) {
  const ext = ctx && typeof ctx["com.google.antigravity/theme"] === "object"
    ? ctx["com.google.antigravity/theme"]
    : null;
  const rawPreset = (ext && (ext.preset || ext.label || ext.id)) || ctx.themePreset || ctx.preset;
  const presetKey = typeof rawPreset === "string" ? rawPreset.trim().toLowerCase() : "";
  const modePresets = ANTIGRAVITY_PRESET_SEEDS[mode] || {};
  const presetSeeds = presetKey && modePresets[presetKey] ? modePresets[presetKey] : null;
  const customSeeds = (ext && typeof ext.seeds === "object" && ext.seeds)
    || (ctx.styles && typeof ctx.styles === "object" && typeof ctx.styles.seeds === "object" && ctx.styles.seeds)
    || (typeof ctx.seeds === "object" && ctx.seeds)
    || null;
  if (!presetSeeds && !customSeeds) return null;
  const merged = { ...(presetSeeds || {}), ...(customSeeds || {}) };
  const derived = {};
  const bg = normalizeColorSeed(merged.background);
  const fg = normalizeColorSeed(merged.foreground);
  const card = normalizeColorSeed(strongContrast ? (merged.cardStrong || merged.card) : merged.card);
  const border = normalizeColorSeed(strongContrast ? merged.borderStrong : merged.border);
  const cardBorder = normalizeColorSeed(strongContrast ? merged.cardBorderStrong : merged.cardBorder);
  const primary = normalizeColorSeed(merged.primary);
  const primaryFg = normalizeColorSeed(merged.primaryForeground);
  const codeFg = normalizeColorSeed(merged.codeForeground);
  const link = normalizeColorSeed(merged.link);
  const success = normalizeColorSeed(merged.success);
  const warning = normalizeColorSeed(merged.warning);
  const error = normalizeColorSeed(merged.error);
  if (bg) derived["--color-background-primary"] = bg;
  if (card) derived["--color-background-secondary"] = card;
  if (fg) derived["--color-text-primary"] = fg;
  if (primary) {
    derived["--color-background-inverse"] = primary;
    derived["--color-ring-primary"] = primary;
  }
  if (primaryFg) derived["--color-text-inverse"] = primaryFg;
  if (codeFg) derived["--color-text-code"] = codeFg;
  if (border) derived["--color-border-primary"] = border;
  if (cardBorder) derived["--color-border-secondary"] = cardBorder;
  if (link || primary) derived["--color-text-info"] = link || primary;
  if (success) derived["--color-text-success"] = success;
  if (warning) derived["--color-text-warning"] = warning;
  if (error) derived["--color-text-danger"] = error;
  return derived;
}

export function applyHostContext(ctx) {
  if (!ctx || typeof ctx !== "object") return;
  const prevTheme =
    document.documentElement.getAttribute("data-theme")
    || (hostContext && (hostContext.theme === "light" || hostContext.theme === "dark") ? hostContext.theme : "");
  const prevStyles =
    hostContext && hostContext.styles && typeof hostContext.styles === "object"
      ? hostContext.styles
      : {};
  const hasStylesKey = "styles" in ctx;
  const nextStyles = ctx.styles && typeof ctx.styles === "object" ? ctx.styles : null;

  let mergedStyles = prevStyles;
  if (hasStylesKey) {
    if (nextStyles) {
      const prevCss = prevStyles.css && typeof prevStyles.css === "object" ? prevStyles.css : {};
      mergedStyles = {
        ...prevStyles,
        ...nextStyles,
        ...("css" in nextStyles
          ? {
              css:
                nextStyles.css && typeof nextStyles.css === "object"
                  ? { ...prevCss, ...nextStyles.css }
                  : null,
            }
          : {}),
      };
    } else {
      mergedStyles = {};
    }
  }

  hostContext = {
    ...hostContext,
    ...ctx,
    styles: mergedStyles,
  };

  const polarityChanged =
    (ctx.theme === "light" || ctx.theme === "dark") && prevTheme && ctx.theme !== prevTheme;
  if (polarityChanged && !(nextStyles && "variables" in nextStyles)) {
    const prevVars =
      hostContext.styles && hostContext.styles.variables && typeof hostContext.styles.variables === "object"
        ? hostContext.styles.variables
        : null;
    if (prevVars) {
      const retained = {};
      for (const [k, v] of Object.entries(prevVars)) {
        if (!k.startsWith("--color-") && !k.startsWith("--shadow-")) {
          retained[k] = v;
        }
      }
      hostContext.styles = { ...hostContext.styles, variables: retained };
    }
  }

  if (ctx.theme === "light" || ctx.theme === "dark") {
    hostThemeExplicit = true;
    document.documentElement.setAttribute("data-theme", ctx.theme);
    document.documentElement.style.colorScheme = ctx.theme;
  }

  const strongContrast = isStrongContrastEnabled(hostContext);
  if (strongContrast) {
    document.documentElement.setAttribute("data-contrast", "strong");
  } else {
    document.documentElement.removeAttribute("data-contrast");
  }

  const subagentWidth = resolveSubagentConversationWidth(extractConversationWidth(hostContext));
  if (subagentWidth) {
    document.documentElement.setAttribute("data-conversation-width", subagentWidth);
  } else {
    document.documentElement.removeAttribute("data-conversation-width");
  }

  const activeMode =
    document.documentElement.getAttribute("data-theme") === "light"
      ? "light"
      : document.documentElement.getAttribute("data-theme") === "dark"
        ? "dark"
        : (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");

  const shouldSyncVars =
    hasStylesKey
    || "theme" in ctx
    || "themePreset" in ctx
    || "preset" in ctx
    || "contrast" in ctx
    || "strongContrast" in ctx
    || "seeds" in ctx
    || "com.google.antigravity/theme" in ctx;

  if (shouldSyncVars) {
    const seedVars = codexTheme ? {} : resolveThemeSeeds(hostContext, activeMode, strongContrast) || {};
    const hostVars =
      hostContext.styles && hostContext.styles.variables && typeof hostContext.styles.variables === "object"
        ? hostContext.styles.variables
        : {};
    const desiredVars = new Map();
    for (const [k, v] of Object.entries(seedVars)) {
      if (k.startsWith("--") && typeof v === "string" && v.trim()) {
        desiredVars.set(k, v.trim());
      }
    }
    for (const [k, v] of Object.entries(hostVars)) {
      if (k.startsWith("--") && typeof v === "string" && v.trim()) {
        desiredVars.set(k, v.trim());
      }
    }
    for (const key of Array.from(appliedHostStyleKeys)) {
      if (!desiredVars.has(key)) {
        document.documentElement.style.removeProperty(key);
        appliedHostStyleKeys.delete(key);
      }
    }
    for (const [k, v] of desiredVars.entries()) {
      document.documentElement.style.setProperty(k, v);
      appliedHostStyleKeys.add(k);
    }
  }

  const shouldClearFonts =
    (hasStylesKey && !nextStyles)
    || Boolean(nextStyles && "css" in nextStyles && (!nextStyles.css || typeof nextStyles.css !== "object"));
  if (shouldClearFonts) {
    const existing = document.getElementById("host-fonts");
    if (existing) existing.remove();
  } else if (nextStyles && nextStyles.css && typeof nextStyles.css === "object" && "fonts" in nextStyles.css) {
    const cssText = nextStyles.css.fonts;
    const existing = document.getElementById("host-fonts");
    if (typeof cssText === "string" && cssText.trim()) {
      const style = existing || document.createElement("style");
      style.id = "host-fonts";
      style.textContent = cssText;
      if (!existing) document.head.appendChild(style);
    } else if (existing) {
      existing.remove();
    }
  }

  if (codexTheme) return;
  ensureWebFonts(
    hostContext.styles && hostContext.styles.variables && typeof hostContext.styles.variables === "object"
      ? hostContext.styles.variables
      : {},
    Boolean(document.getElementById("host-fonts")),
  );
}

export function ensureWebFonts(hostVars, hasHostFontCss) {
  const existing = document.getElementById("telra-web-fonts");
  if (hasHostFontCss) {
    if (existing) existing.remove();
    return;
  }
  const parseFamilies = (raw) =>
    typeof raw === "string"
      ? raw
          .split(",")
          .map((part) => part.trim().replace(/^["']|["']$/g, "").toLowerCase())
          .filter(Boolean)
      : [];
  const sansList = parseFamilies(hostVars && hostVars["--font-sans"]);
  const monoList = parseFamilies(hostVars && hostVars["--font-mono"]);
  const families = [];
  if (sansList.length === 0 || sansList.includes("google sans")) {
    families.push("Google Sans:wght@400;500;600;700");
  }
  if (sansList.includes("google sans flex")) {
    families.push("Google Sans Flex:wght@400;500;600;700");
  }
  if (sansList.includes("inter")) {
    families.push("Inter:wght@400;500;600;700");
  }
  if (monoList.length === 0 || monoList.includes("google sans code")) {
    families.push("Google Sans Code:wght@400;500;600");
  }
  if (families.length === 0) {
    if (existing) existing.remove();
    return;
  }
  const url = new URL("/css2", "https://fonts.googleapis.com");
  for (const fam of families) url.searchParams.append("family", fam);
  url.searchParams.set("display", "swap");
  const href = url.toString();
  if (existing && existing.getAttribute("href") === href) return;
  const link = existing || document.createElement("link");
  link.id = "telra-web-fonts";
  link.rel = "stylesheet";
  link.setAttribute("href", href);
  if (!existing) document.head.appendChild(link);
}

if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
  const colorSchemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
  const syncSystemScheme = (matchesDark) => {
    if (hostThemeExplicit) return;
    const mode = matchesDark ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", mode);
    document.documentElement.style.colorScheme = mode;
  };
  syncSystemScheme(colorSchemeQuery.matches);
  colorSchemeQuery.addEventListener("change", (event) => {
    syncSystemScheme(event.matches);
  });
}
