const STREAM_BOTTOM_SLACK_PX = 60;

function isNearStreamBottom(viewportHeight) {
  const { scrollHeight, scrollTop } = els.stream;
  return scrollHeight - scrollTop - viewportHeight < STREAM_BOTTOM_SLACK_PX;
}

// The growing prompt input shrinks the transcript, which would hide its newest lines.
function keepStreamBottomOnResize() {
  // The Node test harness runs this script without a layout engine.
  if (typeof ResizeObserver === "undefined") return;
  let viewportHeight = els.stream.clientHeight;
  new ResizeObserver(() => {
    const wasNearBottom = isNearStreamBottom(viewportHeight);
    viewportHeight = els.stream.clientHeight;
    // Without a worker the stream holds the conversation picker or an empty state, read from the top.
    if (getActiveWorker() && wasNearBottom) els.stream.scrollTop = els.stream.scrollHeight;
  }).observe(els.stream);
}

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
  if (worker && codexListOnly) {
    const key = "__codex_list_only__";
    if (state.lastStreamKey !== key) {
      state.lastStreamKey = key;
      showInStream(createEmptyMessage(key, "This Codex host supports the worker list only. Streaming, steering and approvals require the MCP Apps UI extension."));
    }
    return;
  }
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
  discardHiddenPermissionOutcomes(worker.worker_id);
  const outcomeKey = Array.from(state.permissionOutcomes.keys()).join(",");
  const workersKey = state.workers.map((w) => `${w.worker_id}:${w.name || ""}`).join(",");
  const streamKey = `${worker.worker_id}|${worker.status}|${isStale ? "stale" : "live"}|${events.length}|${lastEv ? lastEv.seq : 0}|${appliedCount}|${permKey}|${outcomeKey}|${workersKey}`;
  if (streamKey === state.lastStreamKey) {
    return;
  }
  state.lastStreamKey = streamKey;

  const stickToBottom = isNearStreamBottom(els.stream.clientHeight);
  const frag = buildStreamEntries(worker, events, isStale);
  appendPermissionCards(frag, worker);

  showInStream(frag);
  announcePermissions(worker);
  watchPromptCards(els.stream);
  if (stickToBottom) {
    els.stream.scrollTop = els.stream.scrollHeight;
  }
}
