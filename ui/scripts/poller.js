function render() {
  const worker = getActiveWorker();
  renderSwitcher();
  renderConfigBar(worker);
  renderStream(worker);
  renderComposer(worker);
  renderContextUsage(worker);
}

function detachConversation() {
  if (state.scopeSource === "host") return;
  state.conversationId = null;
  state.scopeSource = null;
  state.userDetached = true;
  state.availableConversations = [];
  clearConversationCache();
  render();
  if (connected) void pollOnce(true);
}

function mergePollResult(data, expectedConvId) {
  if (!data || typeof data !== "object") return;
  const incomingConv = extractConversationId(data);
  if (expectedConvId !== undefined && expectedConvId !== state.conversationId) {
    return;
  }
  if (!incomingConv && state.conversationId) {
    return;
  }
  if (incomingConv && incomingConv !== state.conversationId) {
    setConversationScope(incomingConv, "host");
    if (expectedConvId !== undefined) {
      state.pendingRepoll = true;
      render();
      return;
    }
  }
  if (Array.isArray(data.workers)) {
    state.workers = data.workers;
  }
  if (!state.conversationId && Array.isArray(data.available_conversations)) {
    state.availableConversations = data.available_conversations;
  } else if (state.conversationId) {
    state.availableConversations = [];
  }
  if (
    !state.conversationId &&
    state.workers.length === 0 &&
    !state.userDetached &&
    state.availableConversations.length === 1
  ) {
    const sole = state.availableConversations[0];
    if (sole && sole.conversation_id) {
      setConversationScope(sole.conversation_id, "auto");
      render();
      if (connected) void pollOnce(true);
      return;
    }
  }
  const openWorkers = getOpenWorkers();
  const prevActiveId = state.activeWorkerId;
  const payloadWorkerOpen = Boolean(
    data.active_worker_id && openWorkers.some((w) => w.worker_id === data.active_worker_id),
  );
  if (!state.activeWorkerId || !openWorkers.some((w) => w.worker_id === state.activeWorkerId)) {
    state.activeWorkerId = payloadWorkerOpen
      ? data.active_worker_id
      : openWorkers[0]?.worker_id || null;
    state.lastConfigWorkerId = null;
  }
  const targetId = payloadWorkerOpen ? data.active_worker_id : null;
  applyWorkerEvents(
    state.eventsByWorker,
    state.cursorByWorker,
    targetId,
    data.events,
    data.next_seq,
  );
  if (targetId && targetId === state.activeWorkerId && Array.isArray(data.pending_permissions)) {
    state.pendingPermissions = data.pending_permissions;
  } else if (!state.activeWorkerId || state.activeWorkerId !== prevActiveId) {
    state.pendingPermissions = [];
  }
  render();
  if (state.activeWorkerId && targetId !== state.activeWorkerId && connected) {
    void pollOnce(true);
  }
}

function scheduleNextPoll() {
  clearTimeout(state.pollTimer);
  const hasActive = state.workers.some(
    (w) =>
      w.status === "running" ||
      w.status === "steering" ||
      w.status === "needs_permission" ||
      w.status === "starting",
  );
  const delay = hasActive ? 400 : 1500;
  state.pollTimer = setTimeout(() => void pollOnce(false), delay);
}

async function pollOnce(force) {
  if (state.pollInFlight) {
    if (force) state.pendingRepoll = true;
    return;
  }
  state.pollInFlight = true;
  state.pendingRepoll = false;
  const reqConvId = state.conversationId;
  try {
    const workerId = state.activeWorkerId || undefined;
    const sinceSeq = workerId ? state.cursorByWorker.get(workerId) || 0 : 0;
    const res = await callServerTool("poll_events", {
      ...(reqConvId ? { conversation_id: reqConvId } : {}),
      ...(workerId ? { worker_id: workerId } : {}),
      since_seq: sinceSeq,
    });
    if (res && res.structuredContent) {
      mergePollResult(res.structuredContent, reqConvId);
    }
  } catch {
    // Quiet retry on next interval.
  } finally {
    state.pollInFlight = false;
    if (state.pendingRepoll) {
      state.pendingRepoll = false;
      void pollOnce(false);
    } else {
      scheduleNextPoll();
    }
  }
}
