function updateLiveTimers() {
  const now = Date.now();
  if (!state.pollStale) {
    const nodes = els.stream.querySelectorAll("[data-live-start]");
    for (const node of nodes) {
      const startMs = Number(node.getAttribute("data-live-start"));
      if (!Number.isFinite(startMs) || startMs <= 0) continue;
      const prefix = node.getAttribute("data-live-prefix") || "";
      const compact = node.getAttribute("data-live-compact") === "1";
      node.textContent = `${prefix}${formatDuration(now - startMs, compact)}`;
    }
  }
  const relNodes = els.stream.querySelectorAll("[data-rel-ts]");
  for (const node of relNodes) {
    const iso = node.getAttribute("data-rel-ts");
    if (iso) node.textContent = formatRelativeTime(iso);
  }
  renderAboutDialog();
}

// Every render goes through here, so that nodes present in the previous one are kept.
function showInStream(node) {
  const content = document.createDocumentFragment();
  content.appendChild(node);
  patchChildren(els.stream, content);
}

function renderStream(worker) {
  if (!worker) {
    if (isConversationPickerVisible(worker)) renderConversationPicker();
    else renderEmptyStream();
    return;
  }

  const events = getActiveEvents();
  const lastEv = events.length > 0 ? events[events.length - 1] : null;
  const appliedCount = events.reduce((acc, e) => acc + (e.status === "applied" ? 1 : 0), 0);
  const permKey = state.pendingPermissions.map((p) => p.request_id).join(",");
  const isStale = Boolean(state.pollStale);
  const workersKey = state.workers.map((w) => `${w.worker_id}:${w.name || ""}`).join(",");
  const streamKey = `${worker.worker_id}|${worker.status}|${isStale ? "stale" : "live"}|${events.length}|${lastEv ? lastEv.seq : 0}|${appliedCount}|${permKey}|${workersKey}`;
  if (streamKey === state.lastStreamKey) {
    return;
  }
  state.lastStreamKey = streamKey;

  const stickToBottom =
    els.stream.scrollHeight - els.stream.scrollTop - els.stream.clientHeight < 60;
  const frag = buildStreamEntries(worker, events, isStale);
  appendPermissionCards(frag, worker);

  showInStream(frag);
  announcePermissions(worker);
  watchPromptCards(els.stream);
  if (stickToBottom) {
    els.stream.scrollTop = els.stream.scrollHeight;
  }
}
