import { POLL_ERROR_THRESHOLD } from "./constants.js";
import { formatInitErrorWarning, formatRelativeTime } from "./format.js";

const ACTIVE_WORKER_STATUSES = new Set(["starting", "running", "steering", "needs_permission"]);
const DIAG_ERROR_MAX_LENGTH = 120;

let copyStatusTimer = null;
let lastCopyAnnouncement = "";

export function sanitizeDiagnosticText(raw, maxLength = DIAG_ERROR_MAX_LENGTH) {
  if (raw === null || raw === undefined) return "";
  let text = String(raw);
  text = text.replace(/\bBearer\s+\S+/gi, "Bearer [redacted]");
  text = text.replace(
    /([\w-]*(?:token|secret|password|passwd|api[-_]?key|authorization|csrf|conversation[-_]?id)[\w-]*)(["']?\s*[:=]\s*["']?)(?!Bearer \[)[^\s"',;)&}]+/gi,
    "$1$2[redacted]",
  );
  text = text.replace(/\bfile:\/\/\S+/gi, "[path]");
  // Any absolute or home-relative path of two or more segments; URL paths follow a host.
  text = text.replace(/(?<![\w.\]/-])~?\/(?:[\w.@+-]+\/)+[^\s:,;'")]*/g, "[path]");
  text = text.replace(/\b[A-Za-z]:\\[^\s:,;'")]+/g, "[path]");
  text = text.replace(/\b(?:127\.0\.0\.1|localhost):\d+\b/gi, "[local]");
  text = text.replace(/\[::1\](?::\d+)?/g, "[local]");
  text = text.replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "[id]");
  text = text.replace(/\s+/g, " ").trim();
  if (maxLength > 0 && text.length > maxLength) {
    return `${text.slice(0, maxLength - 1)}…`;
  }
  return text;
}

// The viewer's own locale and time zone unless given; the zone name keeps pasted text unambiguous.
export function formatBuildDate(iso, { locale, timeZone } = {}) {
  if (!iso || typeof iso !== "string") return "Unknown";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString(locale, {
    timeZone,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

export function computeConnectionState(isConnected, initError, pollErrorCount, pollStale = false) {
  if (initError) return "init error";
  if (!isConnected) return "connecting";
  if (pollStale || (typeof pollErrorCount === "number" && pollErrorCount >= POLL_ERROR_THRESHOLD)) {
    return "disconnected";
  }
  return "connected";
}

export function hasVersionMismatch(uiVersion, serverVersion) {
  return Boolean(uiVersion && serverVersion && uiVersion !== serverVersion);
}

export function buildDiagnosticsSnapshot(input) {
  const workers = Array.isArray(input.workers) ? input.workers : [];
  const openWorkers = workers.filter((w) => w && w.status !== "closed");
  const activeCount = openWorkers.filter((w) => ACTIVE_WORKER_STATUSES.has(w.status)).length;
  const serverDiag = input.serverDiagnostics || {};
  const mcpVersion = serverDiag.mcpVersion || null;
  const daemonVersion = serverDiag.daemonVersion || null;
  const uiVersion = input.version || "unknown";
  const pollErrorCount = Number.isFinite(input.pollErrorCount) ? input.pollErrorCount : 0;
  const connectionState = computeConnectionState(
    Boolean(input.connected),
    input.initError,
    pollErrorCount,
    Boolean(input.pollStale),
  );
  const mcpMismatch = hasVersionMismatch(uiVersion, mcpVersion);
  const daemonMismatch = hasVersionMismatch(uiVersion, daemonVersion);
  const lastPollRel = input.lastPollOkAt
    ? formatRelativeTime(input.lastPollOkAt, input.nowMs) || "just now"
    : "Never";
  const daemonStartedRel = serverDiag.daemonStartedAt
    ? formatRelativeTime(serverDiag.daemonStartedAt, input.nowMs) || "just now"
    : null;
  // Health is only ever reported by a successful poll, so it goes stale once polling fails.
  const fresh = connectionState === "connected" && pollErrorCount === 0;
  const daemonStatus = !fresh
    ? "unknown"
    : serverDiag.daemonOk === true
      ? "healthy"
      : serverDiag.daemonOk === false
        ? "unhealthy"
        : "unknown";
  const scopeSource = input.scopeSource || "none";
  // Conversation IDs have no fixed shape, so the current one is removed by value.
  const rawPollError = input.conversationId
    ? String(input.lastPollError || "").replaceAll(input.conversationId, "[id]")
    : input.lastPollError;
  const lastPollError = rawPollError ? sanitizeDiagnosticText(rawPollError) : null;
  const initError = input.initError
    ? sanitizeDiagnosticText(formatInitErrorWarning(input.initError))
    : null;

  return {
    version: uiVersion,
    buildId: input.buildId || "dev",
    buildDate: input.buildDate || "",
    buildDateLabel: formatBuildDate(input.buildDate),
    connectionState,
    mcpVersion,
    daemonVersion,
    mcpMismatch,
    daemonMismatch,
    versionMismatch: mcpMismatch || daemonMismatch,
    daemonStatus,
    daemonPid: typeof serverDiag.daemonPid === "number" ? serverDiag.daemonPid : null,
    daemonStartedAt: serverDiag.daemonStartedAt || null,
    daemonStartedRel,
    lastPollOkAt: input.lastPollOkAt || null,
    lastPollRel,
    pollErrorCount,
    lastPollError,
    initError,
    scopeSource,
    openWorkers: openWorkers.length,
    activeWorkers: activeCount,
  };
}

export function formatDiagnosticsMarkdown(snap) {
  const versionLine = snap.buildDate
    ? `${snap.version} (build ${snap.buildId}, ${snap.buildDateLabel})`
    : `${snap.version} (build ${snap.buildId})`;
  const serverParts = [];
  if (snap.mcpVersion) serverParts.push(`MCP ${snap.mcpVersion}`);
  if (snap.daemonVersion) serverParts.push(`daemon ${snap.daemonVersion}`);
  let versionCheck = "unknown";
  if (serverParts.length > 0) {
    versionCheck = snap.versionMismatch
      ? `mismatch (UI ${snap.version}, ${serverParts.join(", ")})`
      : `match (${serverParts.join(", ")})`;
  }
  const daemonLine = snap.daemonStartedAt
    ? `${snap.daemonStatus} (started ${snap.daemonStartedAt})`
    : snap.daemonStatus;
  const lines = [
    "### Telra Diagnostics",
    `- Version: ${versionLine}`,
    `- UI vs server version: ${versionCheck}`,
    `- Connection: ${snap.connectionState}`,
    `- Daemon: ${daemonLine}`,
    `- Last successful poll: ${snap.lastPollRel}`,
    `- Consecutive poll errors: ${snap.pollErrorCount}`,
  ];
  if (snap.lastPollError) {
    lines.push(`- Last poll error: ${snap.lastPollError}`);
  }
  if (snap.initError) {
    lines.push(`- Init error: ${snap.initError}`);
  }
  lines.push(`- Scope source: ${snap.scopeSource}`);
  lines.push(`- Workers: ${snap.openWorkers} open (${snap.activeWorkers} active)`);
  return lines.join("\n");
}

function getCurrentDiagnosticsSnapshot(nowMs = Date.now()) {
  const lastPollOkAt =
    typeof state.lastPollSuccessAt === "number" && Number.isFinite(state.lastPollSuccessAt)
      ? new Date(state.lastPollSuccessAt).toISOString()
      : null;
  return buildDiagnosticsSnapshot({
    version: typeof APP_VERSION === "string" ? APP_VERSION : "unknown",
    buildId: typeof APP_BUILD_ID === "string" ? APP_BUILD_ID : "dev",
    buildDate: typeof APP_BUILD_DATE === "string" ? APP_BUILD_DATE : "",
    connected,
    initError: state.initError,
    pollErrorCount: state.pollFailureCount || 0,
    pollStale: Boolean(state.pollStale),
    lastPollError: state.pollError,
    lastPollOkAt,
    serverDiagnostics: state.serverDiagnostics,
    conversationId: state.conversationId,
    scopeSource: state.scopeSource,
    workers: state.workers,
    nowMs,
  });
}

function setAboutText(id, text) {
  writeText(els[id], text);
}

// Unchanged text is left alone: a rewrite drops the user's selection and re-announces alerts.
function writeText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

function setBadge(el, text, level) {
  if (!el) return;
  writeText(el, text);
  el.className = level ? `about-badge ${level}` : "about-badge";
}

function renderAboutDialog() {
  if (!els.aboutDialog || (!state.aboutOpen && !els.aboutDialog.open)) return;
  const snap = getCurrentDiagnosticsSnapshot();

  setAboutText("aboutVersionPill", `v${snap.version}`);
  setAboutText("aboutVersionValue", snap.version);
  setAboutText("aboutBuildIdValue", snap.buildId);
  setAboutText("aboutBuildDateValue", snap.buildDateLabel);

  const connLevel =
    snap.connectionState === "connected"
      ? "ok"
      : snap.connectionState === "connecting"
        ? "warn"
        : "error";
  setBadge(els.aboutConnectionBadge, snap.connectionState, connLevel);

  const differingDaemon = snap.daemonMismatch && !snap.mcpMismatch ? snap.daemonVersion : null;
  const serverVerLabel = differingDaemon || snap.mcpVersion || snap.daemonVersion || "unknown";
  setAboutText("aboutServerVersionValue", serverVerLabel);
  if (els.aboutServerVersionBadge) {
    if (snap.versionMismatch) {
      els.aboutServerVersionBadge.hidden = false;
      setBadge(els.aboutServerVersionBadge, "mismatch", "warn");
    } else if (snap.mcpVersion || snap.daemonVersion) {
      els.aboutServerVersionBadge.hidden = false;
      setBadge(els.aboutServerVersionBadge, "match", "ok");
    } else {
      els.aboutServerVersionBadge.hidden = true;
    }
  }

  if (els.aboutMismatchAlert) {
    if (snap.versionMismatch) {
      const parts = [];
      if (snap.mcpMismatch) parts.push(`MCP server is ${snap.mcpVersion}`);
      if (snap.daemonMismatch) parts.push(`daemon is ${snap.daemonVersion}`);
      const advice = [];
      if (snap.mcpMismatch) advice.push("Close and reopen the Telra side pane to load updated assets.");
      if (snap.daemonMismatch) {
        advice.push("Run telra-ctl stop-daemon to replace the old daemon; this ends its workers.");
      }
      els.aboutMismatchAlert.hidden = false;
      els.aboutMismatchAlert.classList.remove("error");
      writeText(
        els.aboutMismatchAlert,
        `Version mismatch: sidebar UI is ${snap.version}, ${parts.join(" and ")}. ${advice.join(" ")}`,
      );
    } else if (snap.initError) {
      els.aboutMismatchAlert.hidden = false;
      els.aboutMismatchAlert.classList.add("error");
      writeText(els.aboutMismatchAlert, snap.initError);
    } else {
      els.aboutMismatchAlert.hidden = true;
      writeText(els.aboutMismatchAlert, "");
    }
  }

  const daemonLevel =
    snap.daemonStatus === "healthy" ? "ok" : snap.daemonStatus === "unhealthy" ? "error" : "";
  const daemonParts = [snap.daemonStatus];
  if (snap.daemonPid !== null) daemonParts.push(`PID ${snap.daemonPid}`);
  setBadge(els.aboutDaemonBadge, daemonParts.join(" · "), daemonLevel);
  setAboutText("aboutDaemonStartedValue", snap.daemonStartedRel || "Unknown");
  if (els.aboutDaemonStartedValue && snap.daemonStartedAt) {
    els.aboutDaemonStartedValue.title = snap.daemonStartedAt;
  }

  setAboutText("aboutLastPollValue", snap.lastPollRel);
  if (els.aboutLastPollValue) {
    els.aboutLastPollValue.title = snap.lastPollOkAt || "";
  }

  if (snap.pollErrorCount > 0) {
    setBadge(els.aboutPollErrorsBadge, String(snap.pollErrorCount), "error");
    if (els.aboutPollErrorDetail) {
      els.aboutPollErrorDetail.hidden = !snap.lastPollError;
      writeText(els.aboutPollErrorDetail, snap.lastPollError || "");
    }
  } else {
    setBadge(els.aboutPollErrorsBadge, "0", "");
    if (els.aboutPollErrorDetail) {
      els.aboutPollErrorDetail.hidden = true;
      writeText(els.aboutPollErrorDetail, "");
    }
  }

  setAboutText("aboutScopeValue", snap.scopeSource);
  setAboutText("aboutWorkersValue", `${snap.openWorkers} open (${snap.activeWorkers} active)`);
}

function openAboutDialog() {
  if (!els.aboutDialog) return;
  closePicker();
  closePermPicker();
  closeContextPopover();
  closeMention();
  state.aboutOpen = true;
  renderAboutDialog();
  if (typeof els.aboutDialog.showModal === "function") {
    if (!els.aboutDialog.open) {
      els.aboutDialog.showModal();
    }
  } else {
    els.aboutDialog.setAttribute("open", "");
    els.aboutDialog.open = true;
  }
}

function closeAboutDialog() {
  if (!els.aboutDialog) return;
  if (typeof els.aboutDialog.close === "function" && els.aboutDialog.open) {
    els.aboutDialog.close();
  } else {
    els.aboutDialog.removeAttribute("open");
    els.aboutDialog.open = false;
    state.aboutOpen = false;
  }
}

function legacyCopyText(text) {
  if (typeof document.createElement !== "function" || typeof document.execCommand !== "function") {
    return false;
  }
  const previousFocus = document.activeElement;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
  // showModal() makes the rest of the page inert, so the field must live inside the dialog.
  els.aboutDialog.appendChild(field);
  field.select();
  try {
    return document.execCommand("copy");
  } finally {
    field.remove();
    if (previousFocus && typeof previousFocus.focus === "function") {
      previousFocus.focus({ preventScroll: true });
    }
  }
}

function reportCopyStatus(ok) {
  const btn = els.aboutCopyBtn;
  const status = els.aboutCopyStatus;
  if (!btn || !status) return;
  clearTimeout(copyStatusTimer);
  btn.removeAttribute("data-copied");
  btn.removeAttribute("data-failed");
  let message = ok ? "Copied" : "Copy failed";
  if (message === lastCopyAnnouncement) {
    message += "\u00A0";
  }
  lastCopyAnnouncement = message;
  status.textContent = "";
  status.classList.remove("visible");
  btn.setAttribute(ok ? "data-copied" : "data-failed", "");
  const showMsg = () => {
    status.textContent = message;
    status.classList.add("visible");
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(showMsg);
  } else {
    showMsg();
  }
  copyStatusTimer = setTimeout(() => {
    btn.removeAttribute("data-copied");
    btn.removeAttribute("data-failed");
    status.textContent = "";
    status.classList.remove("visible");
  }, 2000);
}

async function copyDiagnostics() {
  const text = formatDiagnosticsMarkdown(getCurrentDiagnosticsSnapshot());
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else if (!legacyCopyText(text)) {
      throw new Error("Clipboard unavailable");
    }
    reportCopyStatus(true);
  } catch {
    if (legacyCopyText(text)) {
      reportCopyStatus(true);
    } else {
      reportCopyStatus(false);
    }
  }
}

function wireAboutDialog() {
  if (els.aboutBtn) {
    els.aboutBtn.addEventListener("click", () => openAboutDialog());
  }
  if (els.aboutCopyBtn) {
    els.aboutCopyBtn.addEventListener("click", () => {
      void copyDiagnostics();
    });
  }
  if (!els.aboutDialog) return;

  els.aboutDialog.addEventListener("close", () => {
    state.aboutOpen = false;
    els.aboutDialog.returnValue = "";
  });

  // Fallback for browsers without native <dialog closedby="any"> (e.g. Safari)
  if (
    typeof HTMLDialogElement !== "undefined" &&
    !("closedBy" in HTMLDialogElement.prototype)
  ) {
    let pressedOutside = false;
    const isOutside = (e) => {
      const r = els.aboutDialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    els.aboutDialog.addEventListener("pointerdown", (e) => {
      pressedOutside = isOutside(e);
    });
    els.aboutDialog.addEventListener("pointerup", (e) => {
      if (pressedOutside && isOutside(e)) {
        closeAboutDialog();
      }
      pressedOutside = false;
    });
  }
}
