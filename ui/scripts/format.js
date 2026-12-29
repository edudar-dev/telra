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

export function buildPermissionChoices(perm, display = parsePermissionDisplay(perm)) {
  const opts = Array.isArray(perm && perm.options) ? perm.options : [];
  const isAllowOnce = (o) =>
    o &&
    (o.kind === "allow_once" ||
      (!o.kind && /allow_once/i.test(String(o.optionId || ""))));
  const isAllowAlways = (o) =>
    o &&
    (o.kind === "allow_always" ||
      (!o.kind &&
        /always/i.test(String(o.optionId || "")) &&
        /allow/i.test(`${o.optionId || ""} ${o.name || ""}`) &&
        !/reject|deny|never/i.test(`${o.optionId || ""} ${o.name || ""}`)));

  const allowOnceOpt = opts.find(isAllowOnce);
  const allowAlwaysOpts = opts.filter(isAllowAlways);
  const rejectOpt =
    opts.find((o) => o && o.kind === "reject_once") ||
    opts.find((o) => o && o.kind === "reject_always") ||
    opts.find((o) => o && !o.kind && /reject|deny/i.test(String(o.optionId || "")));

  const allowOnceDecision =
    allowOnceOpt && allowOnceOpt.optionId && allowOnceOpt.optionId !== "allow_once"
      ? allowOnceOpt.optionId
      : "allow";
  const rejectDecision =
    rejectOpt &&
    rejectOpt.optionId &&
    rejectOpt.optionId !== "reject_once" &&
    rejectOpt.optionId !== "deny"
      ? rejectOpt.optionId
      : "deny";

  const choices = [
    {
      key: "allow",
      decision: allowOnceDecision,
      label: "Yes, allow this time",
    },
  ];

  const firstToken =
    display.kind === "command" ? display.detail.split(/\s+/)[0] || "" : "";
  const safeCmd = SIMPLE_CMD_TOKEN_RE.test(firstToken) ? firstToken : "";

  if (allowAlwaysOpts.length === 1) {
    const opt = allowAlwaysOpts[0];
    const decision =
      opt.optionId && opt.optionId !== "allow_always" ? opt.optionId : "allow_always";
    choices.push(
      safeCmd
        ? {
            key: `always:${decision}`,
            decision,
            label: "Yes, and always allow ",
            emphasis: `'${safeCmd}'`,
          }
        : {
            key: `always:${decision}`,
            decision,
            label:
              opt.name && opt.name.trim() ? opt.name.trim() : "Yes, and always allow",
          },
    );
  } else {
    for (const opt of allowAlwaysOpts) {
      if (!opt.optionId) continue;
      choices.push({
        key: `always:${opt.optionId}`,
        decision: opt.optionId,
        label: opt.name && opt.name.trim() ? opt.name.trim() : "Yes, and always allow",
      });
    }
  }

  choices.push({
    key: "deny",
    decision: rejectDecision,
    label: "No",
    hint: "(tell the agent what to do instead)",
  });

  return choices;
}
