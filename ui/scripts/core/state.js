export const state = {
  conversationId: null,
  scopeSource: null,
  // Lasts as long as the current conversation; clearConversationCache() resets it.
  autoAttachNoticeDismissed: false,
  availableConversations: [],
  showConversationPicker: false,
  lastFocusSeq: null,
  workers: [],
  activeWorkerId: null,
  // Close requests awaiting a reply, so their tabs show it and repeat clicks are ignored.
  closingWorkerIds: new Set(),
  // A poll sent before a close can still list the worker as open when its reply arrives.
  closedWorkerIds: new Set(),
  eventsByWorker: new Map(),
  cursorByWorker: new Map(),
  pendingPermissions: [],
  permissionSelections: new Map(),
  // The command being shortened in each card, until it is sent.
  permissionRuleEdits: new Map(),
  // Answered requests whose card is still on screen as a notice.
  permissionOutcomes: new Map(),
  announcedPermissions: new Set(),
  pollInFlight: false,
  pendingRepoll: false,
  pollTimer: null,
  pollFailureCount: 0,
  pollError: null,
  pollStale: false,
  // Only scheduled retries advance the backoff; event-driven ones must not.
  pollRetryStep: 0,
  lastImmediateRetryAt: null,
  lastPollSuccessAt: null,
  lastConfigWorkerId: null,
  lastStreamKey: "",
  lastModelPopoverKey: "",
  lastPermPopoverKey: "",
  lastContextPopoverKey: "",
  pickerOpen: false,
  pickerModelId: null,
  permOpen: false,
  contextPopoverOpen: false,
  openGroups: new Set(),
  openTools: new Set(),
  expandedPrompts: new Set(),
  mentionOpen: false,
  mentionQuery: "",
  mentionStart: -1,
  mentionIndex: 0,
  mentionItems: [],
  forwardedMainMessageIds: new Set(),
  inFlightMainMessageIds: new Set(),
  pendingAckMainMessageIds: new Set(),
  failedMainMessageRetryAt: new Map(),
  initError: null,
  aboutOpen: false,
  serverDiagnostics: {
    mcpVersion: null,
    daemonVersion: null,
    daemonOk: null,
    daemonPid: null,
    daemonStartedAt: null,
  },
};

export function getOpenWorkers(workers = state.workers) {
  return workers.filter((w) => w.status !== "closed");
}

export function getActiveWorker() {
  const open = getOpenWorkers();
  return open.find((w) => w.worker_id === state.activeWorkerId) || null;
}

export function getActiveEvents() {
  if (!state.activeWorkerId) return [];
  return state.eventsByWorker.get(state.activeWorkerId) || [];
}

export function isConversationPickerVisible(worker = getActiveWorker()) {
  return (
    !worker &&
    !state.conversationId &&
    state.showConversationPicker &&
    state.availableConversations.length > 0
  );
}

export function shouldHideComposer(worker = getActiveWorker()) {
  return !worker;
}

export function applyWorkerEvents(eventsByWorker, cursorByWorker, targetId, events, nextSeq) {
  if (targetId && Array.isArray(events) && events.length > 0) {
    const existing = eventsByWorker.get(targetId) || [];
    const seenSeq = new Set(existing.map((e) => e.seq));
    for (const ev of events) {
      if (ev.type === "user_steer_applied" && ev.target_seq) {
        const marker = existing.find((x) => x.seq === ev.target_seq);
        if (marker) marker.status = "applied";
      }
      if (ev.type === "peer_message_updated" && ev.target_seq && ev.status) {
        const marker = existing.find((x) => x.seq === ev.target_seq);
        if (marker && marker.type === "peer_message") marker.status = ev.status;
      }
      if (!seenSeq.has(ev.seq)) {
        existing.push(ev);
        seenSeq.add(ev.seq);
      }
    }
    eventsByWorker.set(targetId, existing);
  }
  if (targetId && typeof nextSeq === "number") {
    const prev = cursorByWorker.get(targetId) || 0;
    if (nextSeq > prev) {
      cursorByWorker.set(targetId, nextSeq);
    }
  }
}

export function clearConversationCache() {
  state.autoAttachNoticeDismissed = false;
  state.workers = [];
  state.activeWorkerId = null;
  state.closingWorkerIds.clear();
  state.closedWorkerIds.clear();
  state.eventsByWorker.clear();
  state.cursorByWorker.clear();
  state.pendingPermissions = [];
  state.permissionSelections.clear();
  state.permissionRuleEdits.clear();
  state.permissionOutcomes.clear();
  state.announcedPermissions.clear();
  if (typeof dismissError === "function" && typeof els !== "undefined") dismissError();
  state.lastConfigWorkerId = null;
  state.lastStreamKey = "";
  if (typeof els !== "undefined" && els.promptInput) {
    els.promptInput.value = "";
  }
  if (typeof closePicker === "function") closePicker();
  if (typeof closePermPicker === "function") closePermPicker();
  if (typeof closeContextPopover === "function") closeContextPopover();
  if (typeof closeMention === "function") closeMention();
}

export function setConversationScope(nextConvId, source = "host") {
  const normalized = typeof nextConvId === "string" ? nextConvId.trim() : "";
  if (!normalized) return false;
  if (normalized === state.conversationId) {
    if (source === "host") {
      state.scopeSource = "host";
      state.showConversationPicker = false;
    }
    return false;
  }
  state.conversationId = normalized;
  state.scopeSource = source;
  state.showConversationPicker = false;
  state.availableConversations = [];
  clearConversationCache();
  return true;
}
