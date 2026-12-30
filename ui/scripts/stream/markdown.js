import { escapeHtml } from "../core/format.js";

export const FILE_REF_EXTENSIONS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
  "html", "htm", "css", "scss", "less", "json", "jsonc",
  "md", "mdx", "txt", "yml", "yaml", "toml", "xml", "svg",
  "sh", "bash", "zsh", "py", "rb", "go", "rs", "java", "kt",
  "swift", "c", "h", "cpp", "hpp", "cs", "php", "sql",
  "graphql", "gql", "vue", "svelte", "astro", "env", "lock",
  "log", "csv", "ini", "cfg", "conf",
]);

export const FILE_REF_BASENAMES = new Set([
  "Dockerfile", "Makefile", "Procfile", "Gemfile", "Rakefile", "Justfile",
  "README", "LICENSE", "CHANGELOG", ".gitignore", ".gitattributes",
  ".editorconfig", ".npmrc", ".nvmrc", ".env", ".env.local", ".env.example",
  ".prettierrc", ".eslintrc",
]);

export function fileTypeIconSvg(ext) {
  const e = (ext || "").toLowerCase();
  if (e === "html" || e === "htm" || e === "xml" || e === "svg" || e === "vue" || e === "svelte" || e === "astro") {
    return `<svg viewBox="0 0 16 16" fill="none" stroke="#e44d26" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 4.5L2 8l3.5 3.5"/><path d="M10.5 4.5L14 8l-3.5 3.5"/><path d="M9 3.5L7 12.5"/></svg>`;
  }
  if (e === "ts" || e === "tsx" || e === "mts" || e === "cts") {
    return `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.5" y="1.5" width="13" height="13" rx="2.5" fill="#3178c6"/><text x="8" y="11.2" text-anchor="middle" fill="#ffffff" font-family="system-ui, sans-serif" font-size="7.5" font-weight="700">TS</text></svg>`;
  }
  if (e === "js" || e === "jsx" || e === "mjs" || e === "cjs") {
    return `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.5" y="1.5" width="13" height="13" rx="2.5" fill="#eab308"/><text x="8" y="11.2" text-anchor="middle" fill="#18181b" font-family="system-ui, sans-serif" font-size="7.5" font-weight="700">JS</text></svg>`;
  }
  if (e === "css" || e === "scss" || e === "less") {
    return `<svg viewBox="0 0 16 16" fill="none" stroke="#a78bfa" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M6 3L4.5 13M11.5 3L10 13M3 6h10.5M2.5 10H13"/></svg>`;
  }
  if (e === "json" || e === "jsonc") {
    return `<svg viewBox="0 0 16 16" fill="none" stroke="#eab308" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 3.5C4.2 3.5 4 4.3 4 5.2v1.3c0 .8-.5 1.5-1.2 1.5.7 0 1.2.7 1.2 1.5v1.3c0 .9.2 1.7 1.5 1.7"/><path d="M10.5 3.5c1.3 0 1.5.8 1.5 1.7v1.3c0 .8.5 1.5 1.2 1.5-.7 0-1.2.7-1.2 1.5v1.3c0 .9-.2 1.7-1.5 1.7"/></svg>`;
  }
  if (e === "md" || e === "mdx") {
    return `<svg viewBox="0 0 16 16" fill="none" stroke="#60a5fa" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.8"/><path d="M4.5 10V6l2 2 2-2v4"/><path d="M11.2 6v4m0 0l-1.3-1.3m1.3 1.3l1.3-1.3"/></svg>`;
  }
  if (e === "sh" || e === "bash" || e === "zsh") {
    return `<svg viewBox="0 0 16 16" fill="none" stroke="#4ade80" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5l3.5 3L3 11"/><path d="M8 11h5"/></svg>`;
  }
  return `<svg viewBox="0 0 16 16" fill="none" stroke="var(--text-tertiary)" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2.5h5.5L13 6v7.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z"/><path d="M9.5 2.5V6H13"/></svg>`;
}

export function toFileHref(filePath, lineSuffix) {
  const normalized = filePath.replace(/\\/g, "/");
  const encoded = normalized
    .split("/")
    .map((seg, i) => (i === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join("/");
  const base = normalized.startsWith("/") ? `file://${encoded}` : `file:///${encoded}`;
  if (!lineSuffix) return base;
  return `${base}#L${lineSuffix.replace(/-(\d+)$/, "-L$1")}`;
}

export function parseFileRef(raw, baseCwd) {
  if (!raw || typeof raw !== "string") return null;
  if (/[\s&()[\]{};=,*?'"<>]/.test(raw)) return null;
  if (/^(?:https?|mailto):/i.test(raw)) return null;
  let fullPath = raw;
  if (fullPath.startsWith("file://")) {
    fullPath = fullPath.slice("file://".length);
    fullPath = fullPath.replace(/^\/([a-zA-Z]:\/)/, "$1");
    try {
      fullPath = decodeURIComponent(fullPath);
    } catch {
      // Keep raw slice if percent-encoding is malformed.
    }
  }
  let lineSuffix = "";
  const hashLineMatch = fullPath.match(/#L(\d+(?:-L?\d+)?)$/i);
  if (hashLineMatch) {
    lineSuffix = hashLineMatch[1].replace(/L/gi, "");
    fullPath = fullPath.slice(0, -hashLineMatch[0].length);
  } else {
    const colonLineMatch = fullPath.match(/:(\d+(?:-\d+)?(?::\d+)?)$/);
    if (colonLineMatch) {
      lineSuffix = colonLineMatch[1];
      fullPath = fullPath.slice(0, -colonLineMatch[0].length);
    }
  }
  if (!fullPath || fullPath.endsWith("/") || fullPath.endsWith("\\")) return null;
  const segments = fullPath.split(/[/\\]/);
  const basename = segments[segments.length - 1] || "";
  if (!basename) return null;
  const dotIdx = basename.lastIndexOf(".");
  const ext = dotIdx > 0 ? basename.slice(dotIdx + 1).toLowerCase() : "";
  if (!FILE_REF_EXTENSIONS.has(ext) && !FILE_REF_BASENAMES.has(basename)) {
    return null;
  }
  let resolvedPath = fullPath;
  if (
    !resolvedPath.startsWith("/") &&
    !/^[a-zA-Z]:[/\\]/.test(resolvedPath) &&
    typeof baseCwd === "string" &&
    baseCwd.trim()
  ) {
    resolvedPath = `${baseCwd.trim().replace(/[/\\]+$/, "")}/${resolvedPath.replace(/^\.\/+/, "")}`;
  }
  return {
    fullPath: lineSuffix ? `${resolvedPath}:${lineSuffix}` : resolvedPath,
    href: toFileHref(resolvedPath, lineSuffix),
    basename,
    ext,
    lineSuffix,
  };
}

export function renderFileRefChip(ref) {
  const lineHtml = ref.lineSuffix
    ? `<span class="file-ref-line">:${escapeHtml(ref.lineSuffix)}</span>`
    : "";
  return `<a class="file-ref" href="${escapeHtml(ref.href)}" title="${escapeHtml(ref.fullPath)}" data-file-href="${escapeHtml(ref.href)}" target="_blank" rel="noopener"><span class="file-ref-icon">${fileTypeIconSvg(ref.ext)}</span><span class="file-ref-name">${escapeHtml(ref.basename)}</span>${lineHtml}</a>`;
}

// Fence languages whose line breaks carry no column layout, so long lines can wrap.
const PROSE_FENCE_LANGUAGES = new Set(["", "text", "txt", "md", "markdown"]);

const WRAP_ICON_SVG = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 3.5h11M2.5 8h9a2.25 2.25 0 0 1 0 4.5H8.5M10 10.5l-2 2 2 2M2.5 12.5h3"/></svg>`;

function renderCodeBlock(language, code) {
  const wraps = PROSE_FENCE_LANGUAGES.has(language.toLowerCase());
  return `<div class="code-block" data-wrap="${wraps ? "on" : "off"}"><button type="button" class="code-wrap-btn" aria-label="Wrap lines" aria-pressed="${wraps}" title="Wrap lines">${WRAP_ICON_SVG}</button><pre><code>${code}</code></pre></div>`;
}

// The choice lives in the DOM, where stream patching keeps it until the block is replaced.
export function toggleCodeWrap(button) {
  const wraps = button.getAttribute("aria-pressed") !== "true";
  button.setAttribute("aria-pressed", String(wraps));
  button.closest(".code-block").setAttribute("data-wrap", wraps ? "on" : "off");
}

export function renderMarkdown(raw, baseCwd) {
  let text = escapeHtml(raw || "");
  const codeBlocks = [];
  text = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, language, code) => {
    const token = `\u0000CODEBLOCK${codeBlocks.length}\u0000`;
    codeBlocks.push(renderCodeBlock(language, code));
    return token;
  });
  text = text.replace(/\[([^\]]+)\]\((file:\/\/[^)\s]+)\)/g, (match, _label, url) => {
    const ref = parseFileRef(url, baseCwd);
    return ref ? renderFileRefChip(ref) : match;
  });
  text = text.replace(/`([^`\n]+)`/g, (_, inner) => {
    const ref = parseFileRef(inner, baseCwd);
    return ref ? renderFileRefChip(ref) : `<code>${inner}</code>`;
  });
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  text = text.replace(/^### (.+)$/gm, "<h3>$1</h3>");
  text = text.replace(/^## (.+)$/gm, "<h2>$1</h2>");
  text = text.replace(/^# (.+)$/gm, "<h1>$1</h1>");
  text = text.replace(
    /(^\|[^\n]+\|[ \t]*\n\|[ \t:|-]+\|[ \t]*(?:\n\|[^\n]+\|[ \t]*)*)/gm,
    (block) => {
      const rows = block
        .trim()
        .split("\n")
        .map((line) =>
          line
            .trim()
            .replace(/^\||\|$/g, "")
            .split("|")
            .map((cell) => cell.trim()),
        );
      if (rows.length < 2) return block;
      const head = `<thead><tr>${rows[0].map((c) => `<th>${c}</th>`).join("")}</tr></thead>`;
      const bodyRows = rows
        .slice(2)
        .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
        .join("");
      return `\n\n<table>${head}${bodyRows ? `<tbody>${bodyRows}</tbody>` : ""}</table>\n\n`;
    },
  );
  text = text.replace(/^- (.+)$/gm, "<li>$1</li>");
  text = text.replace(/(<li>.*<\/li>\n?)+/g, (m) => `<ul>${m}</ul>`);
  text = text.replace(/^\d+\. (.+)$/gm, "<oli>$1</oli>");
  text = text.replace(/(<oli>.*<\/oli>\n?)+/g, (m) => `<ol>${m.replace(/<(\/?)oli>/g, "<$1li>")}</ol>`);
  const parts = text.split(/\n{2,}/).map((p) => {
    const t = p.trim();
    if (!t) return "";
    if (
      t.startsWith("\u0000CODEBLOCK") ||
      t.startsWith("<pre>") ||
      t.startsWith("<h") ||
      t.startsWith("<ul>") ||
      t.startsWith("<ol>") ||
      t.startsWith("<table>")
    ) {
      return t;
    }
    return `<p>${t.replace(/\n/g, "<br>")}</p>`;
  });
  return parts
    .join("")
    .replace(/\u0000CODEBLOCK(\d+)\u0000/g, (_, idx) => codeBlocks[Number(idx)] || "");
}
