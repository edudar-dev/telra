export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function parseTs(ts) {
  if (!ts) return 0;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : 0;
}

export function formatDuration(ms, compact = false) {
  const safe = Math.max(0, Math.round(ms));
  if (compact && safe < 1000) {
    return `${safe}ms`;
  }
  const sec = Math.floor(safe / 1000);
  if (sec < 1) return compact ? `${safe}ms` : "<1s";
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function formatShortConvId(id) {
  const text = String(id || "");
  return text.length <= 12 ? text : `${text.slice(0, 8)}…`;
}

export function formatCompactTokens(count) {
  if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) {
    return "0";
  }
  const whole = Math.round(count);
  if (whole < 1000) {
    return String(whole);
  }
  if (whole < 1_000_000) {
    const k = whole / 1000;
    const rounded = k.toFixed(1).replace(/\.0$/, "");
    if (rounded === "1000") return "1M";
    return `${rounded}K`;
  }
  return `${(whole / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

export function formatRelativeTime(iso, nowMs = Date.now()) {
  const ms = parseTs(iso);
  if (!ms) return "";
  const diff = Math.max(0, nowMs - ms);
  const sec = Math.floor(diff / 1000);
  if (sec < 5) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

export function formatMainInboxWakeMessage(msg, workers) {
  const senderId = msg && typeof msg.sender === "string" ? msg.sender.trim() : "";
  const matched =
    senderId && Array.isArray(workers)
      ? workers.find((w) => w && w.worker_id === senderId)
      : null;
  const rawName =
    (msg && typeof msg.sender_name === "string" && msg.sender_name.trim()) ||
    (matched && typeof matched.name === "string" && matched.name.trim()) ||
    "";
  const label =
    rawName && senderId && rawName !== senderId
      ? `${rawName} (${senderId})`
      : rawName || senderId || "worker";
  const body = msg && typeof msg.body === "string" ? msg.body : "";
  return `[Message from ${label}]\n${body}`;
}

export function extractConversationId(obj, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 1) return "";
  const direct =
    obj.conversation_id ??
    obj.conversationId ??
    obj["com.google.antigravity/conversationId"] ??
    obj["com.google.antigravity/conversation_id"] ??
    obj.cascadeId ??
    obj.cascade_id;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const nested = obj["com.google.antigravity/conversation"] ?? obj.conversation;
  if (typeof nested === "string" && nested.trim()) return nested.trim();
  if (nested && typeof nested === "object") {
    const id = nested.conversationId ?? nested.conversation_id ?? nested.id;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  if (depth === 0) {
    const meta = obj._meta ?? obj.meta;
    if (meta && typeof meta === "object") {
      const id = extractConversationId(meta, depth + 1);
      if (id) return id;
    }
  }
  return "";
}

const INIT_ERROR_COPY = {
  init: {
    title: "Telra couldn't start",
    guidance:
      "Try closing and reopening the Telra side pane. If this persists, restart Antigravity or update the Telra plugin.",
  },
  connect: {
    title: "Couldn't connect to Antigravity",
    guidance:
      "Try closing and reopening the Telra side pane. If this persists, restart Antigravity or update the Telra plugin.",
  },
};

export function createInitError(kind, err) {
  const normalizedKind = kind === "connect" ? "connect" : "init";
  const copy = INIT_ERROR_COPY[normalizedKind];
  const rawMessage =
    err && typeof err.message === "string" ? err.message.trim() : err ? String(err).trim() : "";
  return {
    kind: normalizedKind,
    title: copy.title,
    guidance: copy.guidance,
    detail: rawMessage,
  };
}

export function formatInitErrorWarning(initError) {
  if (!initError) return "";
  if (typeof initError === "string") return initError;
  const title = initError.title || INIT_ERROR_COPY.init.title;
  const detail = typeof initError.detail === "string" ? initError.detail.trim() : "";
  return detail ? `${title}: ${detail}` : title;
}

const SHELL_COMMAND_PREFIX_RE = /^run(?:\s+shell)?\s+command\s*:\s*([\s\S]+)$/i;
const SIMPLE_CMD_TOKEN_RE = /^[a-zA-Z0-9._-]+$/;

export function parsePermissionDisplay(perm) {
  const rawTitle =
    perm && typeof perm.title === "string" && perm.title.trim()
      ? perm.title.trim()
      : perm && typeof perm.tool_call_id === "string" && perm.tool_call_id.trim()
        ? perm.tool_call_id.trim()
        : "Tool approval";
  const match = SHELL_COMMAND_PREFIX_RE.exec(rawTitle);
  if (match && match[1].trim()) {
    return {
      kind: "command",
      heading: "Allow command?",
      detail: match[1].trim(),
    };
  }
  return {
    kind: "permission",
    heading: "Allow this action?",
    detail: rawTitle,
  };
}

const GENERIC_ALLOW_ONCE_NAME_RE = /^(?:allow|allow\s+once|yes|approve)$/i;
const GENERIC_ALLOW_ALWAYS_NAME_RE =
  /^(?:allow|yes|approve|always\s+allow|allow\s+always|yes,?\s+and\s+always\s+allow)$/i;
const GENERIC_REJECT_ONCE_NAME_RE = /^(?:deny|deny\s+once|reject|reject\s+once|no)$/i;
const PERMANENT_LABEL_RE = /\b(?:always|forever|permanent(?:ly)?|never|remember)\b/i;

function isAlwaysPermissionText(opt) {
  return /always|forever|permanent/i.test(`${opt.optionId || ""} ${opt.name || ""}`);
}

function isNegativePermissionText(opt) {
  return /reject|deny|never/i.test(`${opt.optionId || ""} ${opt.name || ""}`);
}

function classifyPermissionOption(opt) {
  if (opt.kind === "allow_once") return "allow_once";
  if (opt.kind === "allow_always") return "allow_always";
  if (opt.kind === "reject_once") return "reject_once";
  if (opt.kind === "reject_always") return "reject_always";
  if (!opt.kind) {
    const text = `${opt.optionId || ""} ${opt.name || ""}`;
    if (isAlwaysPermissionText(opt) && /allow|approve/i.test(text) && !isNegativePermissionText(opt)) {
      return "allow_always";
    }
    if (/allow|approve/i.test(text) && !isAlwaysPermissionText(opt) && !isNegativePermissionText(opt)) {
      return "allow_once";
    }
    if (isNegativePermissionText(opt) && (isAlwaysPermissionText(opt) || /never/i.test(text))) {
      return "reject_always";
    }
    if (isNegativePermissionText(opt) && !isAlwaysPermissionText(opt)) {
      return "reject_once";
    }
  }
  return "other";
}

function ensurePermanentLabel(rawName, fallback) {
  if (!rawName) return fallback;
  return PERMANENT_LABEL_RE.test(rawName) ? rawName : `${rawName} (always)`;
}

// Telra's own trust, offered by the daemon. It ends with the worker, unlike agy's "always".
function workerRuleChoice(rule) {
  if (!rule) return null;
  // Permanent, so that it is never the choice selected before the user picks one.
  const choice = {
    key: "worker-rule",
    decision: "allow_worker",
    kind: "allow_worker",
    permanent: true,
  };
  if (rule.kind !== "tool") return { ...choice, label: "Yes, always allow for this worker" };
  return {
    ...choice,
    label: "Yes, always allow ",
    emphasis: `${rule.server}/${rule.tool}`,
    suffix: " for this worker",
  };
}

export function buildPermissionChoices(perm, display = parsePermissionDisplay(perm)) {
  const rawOpts = Array.isArray(perm && perm.options) ? perm.options : [];
  const seenIds = new Set();
  const grouped = {
    allow_once: [],
    allow_always: [],
    other: [],
    reject_once: [],
    reject_always: [],
  };

  for (const opt of rawOpts) {
    if (!opt || typeof opt.optionId !== "string" || !opt.optionId.length) continue;
    if (seenIds.has(opt.optionId)) continue;
    seenIds.add(opt.optionId);
    grouped[classifyPermissionOption(opt)].push(opt);
  }

  const firstToken =
    display.kind === "command" ? display.detail.split(/\s+/)[0] || "" : "";
  const safeCmd = SIMPLE_CMD_TOKEN_RE.test(firstToken) ? firstToken : "";

  const choices = [];

  for (const opt of grouped.allow_once) {
    const rawName = typeof opt.name === "string" ? opt.name.trim() : "";
    const label =
      !rawName || GENERIC_ALLOW_ONCE_NAME_RE.test(rawName)
        ? "Yes, allow this time"
        : rawName;
    choices.push({
      key: `opt:${opt.optionId}`,
      decision: opt.optionId,
      kind: "allow_once",
      label,
    });
  }

  const workerChoice = workerRuleChoice(perm && perm.worker_rule);
  if (workerChoice) choices.push(workerChoice);

  const singleAllowAlways = grouped.allow_always.length === 1;
  for (const opt of grouped.allow_always) {
    const rawName = typeof opt.name === "string" ? opt.name.trim() : "";
    const isGeneric = !rawName || GENERIC_ALLOW_ALWAYS_NAME_RE.test(rawName);
    if (singleAllowAlways && safeCmd && isGeneric) {
      choices.push({
        key: `opt:${opt.optionId}`,
        decision: opt.optionId,
        kind: "allow_always",
        permanent: true,
        label: "Yes, and always allow ",
        emphasis: `'${safeCmd}'`,
      });
    } else {
      choices.push({
        key: `opt:${opt.optionId}`,
        decision: opt.optionId,
        kind: "allow_always",
        permanent: true,
        label: isGeneric
          ? "Yes, and always allow"
          : ensurePermanentLabel(rawName, "Yes, and always allow"),
      });
    }
  }

  for (const opt of grouped.other) {
    const rawName = typeof opt.name === "string" ? opt.name.trim() : "";
    choices.push({
      key: `opt:${opt.optionId}`,
      decision: opt.optionId,
      kind: "other",
      label: rawName || opt.optionId,
    });
  }

  for (const opt of grouped.reject_once) {
    const rawName = typeof opt.name === "string" ? opt.name.trim() : "";
    const isGeneric = !rawName || GENERIC_REJECT_ONCE_NAME_RE.test(rawName);
    choices.push({
      key: `opt:${opt.optionId}`,
      decision: opt.optionId,
      kind: "reject_once",
      label: isGeneric ? "No" : rawName,
      hint: "(tell the agent what to do instead)",
    });
  }

  for (const opt of grouped.reject_always) {
    const rawName = typeof opt.name === "string" ? opt.name.trim() : "";
    choices.push({
      key: `opt:${opt.optionId}`,
      decision: opt.optionId,
      kind: "reject_always",
      permanent: true,
      label: ensurePermanentLabel(rawName, "Never allow"),
    });
  }

  return choices;
}
