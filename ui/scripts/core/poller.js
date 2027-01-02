function render() {
  const worker = getActiveWorker();
  renderSwitcher();
  renderConfigBar(worker);
  renderTopbarVisibility();
  renderStream(worker);
  renderComposer(worker);
  renderContextUsage(worker);
  renderAboutDialog();
}

function detachConversation() {
  if (state.scopeSource === "host") return;
  state.conversationId = null;
  state.scopeSource = null;
  state.showConversationPicker = true;
  state.availableConversations = [];
  state.lastFocusSeq = null;
  clearConversationCache();
  render();
  if (connected) void pollOnce(true);
}

function getEligibleMainMessages(messages, convId) {
  if (!connected || !hostCapabilities.message) return { toSend: [], toAck: [] };
  if (
    state.scopeSource !== "host" ||
    !convId ||
    !state.conversationId ||
    convId !== state.conversationId
  ) {
    return { toSend: [], toAck: [] };
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return { toSend: [], toAck: [] };
  }
  const now = Date.now();
  const toSend = [];
  const toAck = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || typeof msg.id !== "string" || !msg.id) continue;
    if (msg.conversation_id !== convId) continue;
    if (msg.delivered_to_waiter === true) continue;
    if (state.forwardedMainMessageIds.has(msg.id)) {
      if (state.pendingAckMainMessageIds.has(msg.id) && !state.inFlightMainMessageIds.has(msg.id)) {
        toAck.push(msg.id);
      }
      continue;
    }
    if (state.inFlightMainMessageIds.has(msg.id)) continue;
    const retryAt = state.failedMainMessageRetryAt.get(msg.id) || 0;
    if (now < retryAt) continue;
    toSend.push(msg);
  }
  return { toSend, toAck };
}

async function ackMainMessages(convId, messageIds) {
  if (!convId || !Array.isArray(messageIds) || messageIds.length === 0) return;
  for (const id of messageIds) state.pendingAckMainMessageIds.add(id);
  try {
    const res = await callServerTool("ack_main_messages", {
      conversation_id: convId,
      message_ids: messageIds,
    });
    if (res && !res.isError) {
      for (const id of messageIds) state.pendingAckMainMessageIds.delete(id);
    }
  } catch {
    // Keep IDs in pendingAckMainMessageIds so the next poll retries ack-only without re-sending.
  }
}

async function forwardMainMessages(messages, convId) {
  const { toSend, toAck } = getEligibleMainMessages(messages, convId);
  if (toSend.length === 0 && toAck.length === 0) return;

  for (const msg of toSend) {
    state.inFlightMainMessageIds.add(msg.id);
  }
  for (const id of toAck) {
    state.inFlightMainMessageIds.add(id);
  }

  const ackIds = [...toAck];
  try {
    for (const msg of toSend) {
      if (
        tornDown ||
        !connected ||
        !hostCapabilities.message ||
        state.scopeSource !== "host" ||
        state.conversationId !== convId
      ) {
        break;
      }
      const text = formatMainInboxWakeMessage(msg, state.workers);
      try {
        await sendToMain(text);
        state.forwardedMainMessageIds.add(msg.id);
        state.failedMainMessageRetryAt.delete(msg.id);
        state.pendingAckMainMessageIds.add(msg.id);
        ackIds.push(msg.id);
      } catch {
        // Preserve unacked message in main_inbox and back off before retrying.
        state.failedMainMessageRetryAt.set(msg.id, Date.now() + MAIN_MESSAGE_RETRY_DELAY_MS);
      }
    }
    if (ackIds.length > 0) {
      await ackMainMessages(convId, ackIds);
    }
  } finally {
    for (const msg of toSend) {
      state.inFlightMainMessageIds.delete(msg.id);
    }
    for (const id of toAck) {
      state.inFlightMainMessageIds.delete(id);
    }
  }
}

function mergeServerDiagnostics(diag) {
  if (!diag || typeof diag !== "object") return;
  const next = state.serverDiagnostics || {};
  if (typeof diag.mcp_version === "string" && diag.mcp_version.trim()) {
    next.mcpVersion = diag.mcp_version.trim();
  }
  if (typeof diag.daemon_version === "string" && diag.daemon_version.trim()) {
    next.daemonVersion = diag.daemon_version.trim();
  }
  if (typeof diag.daemon_ok === "boolean") {
    next.daemonOk = diag.daemon_ok;
  }
  if (typeof diag.daemon_pid === "number" && Number.isFinite(diag.daemon_pid)) {
    next.daemonPid = diag.daemon_pid;
  }
  if (typeof diag.daemon_started_at === "string" && diag.daemon_started_at.trim()) {
    next.daemonStartedAt = diag.daemon_started_at.trim();
  }
  state.serverDiagnostics = next;
}

function mergePollResult(data, expectedConvId) {
  if (!data || typeof data !== "object") return;
  if (data.diagnostics) {
    mergeServerDiagnostics(data.diagnostics);
  }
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
  const hasFocusSeq = typeof data.focus_seq === "number" && Number.isFinite(data.focus_seq);
  const focusConv = extractConversationId({ conversation_id: data.focus_conversation_id });
  if (hasFocusSeq) {
    if (
      state.lastFocusSeq === null ||
      (expectedConvId !== undefined && data.focus_seq < state.lastFocusSeq)
    ) {
      // Baseline on initial unscoped poll, after detach, or after daemon restart (#53).
      state.lastFocusSeq = data.focus_seq;
    } else if (data.focus_seq > state.lastFocusSeq) {
      state.lastFocusSeq = data.focus_seq;
      if (!state.conversationId && !incomingConv && focusConv) {
        // Only auto-attach on daemon-global focus_seq when no other conversation is active;
        // otherwise concurrent chats can hijack an unscoped pane (#112).
        const hasOnlyFocusedConversation =
          Array.isArray(data.available_conversations) &&
          !data.available_conversations.some(
            (c) => c && typeof c.conversation_id === "string" && c.conversation_id !== focusConv,
          );
        if (hasOnlyFocusedConversation) {
          setConversationScope(focusConv, "auto");
          if (expectedConvId !== undefined) {
            state.pendingRepoll = true;
          } else if (connected) {
            void pollOnce(true);
          }
          render();
          return;
        }
      }
    }
  }
  if (Array.isArray(data.workers)) {
    state.workers = data.workers.map((w) =>
      state.closedWorkerIds.has(w.worker_id) ? { ...w, status: "closed" } : w,
    );
  }
  if (!state.conversationId && Array.isArray(data.available_conversations)) {
    state.availableConversations = data.available_conversations;
    if (state.availableConversations.length === 0) {
      state.showConversationPicker = false;
    }
  } else if (state.conversationId) {
    state.availableConversations = [];
    state.showConversationPicker = false;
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
  const prevCursor = targetId ? state.cursorByWorker.get(targetId) || 0 : 0;
  applyWorkerEvents(
    state.eventsByWorker,
    state.cursorByWorker,
    targetId,
    data.events,
    data.next_seq,
  );
  const nextCursor = targetId ? state.cursorByWorker.get(targetId) || 0 : 0;
  const cursorAdvanced = nextCursor > prevCursor;
  if (targetId && Array.isArray(data.pending_permissions)) {
    prunePermissionSelections(targetId, data.pending_permissions);
  }
  if (targetId && targetId === state.activeWorkerId && Array.isArray(data.pending_permissions)) {
    state.pendingPermissions = data.pending_permissions;
  } else if (!state.activeWorkerId || state.activeWorkerId !== prevActiveId) {
    state.pendingPermissions = [];
  }
  render();
  if (
    state.scopeSource === "host" &&
    incomingConv &&
    state.conversationId &&
    incomingConv === state.conversationId
  ) {
    void forwardMainMessages(data.main_messages, incomingConv);
  }
  if (
    connected &&
    ((data.has_more === true && cursorAdvanced && targetId === state.activeWorkerId) ||
      (state.activeWorkerId && targetId !== state.activeWorkerId && "active_worker_id" in data))
  ) {
    void pollOnce(true);
  }
}

function extractPollErrorMessage(errOrRes) {
  // toolError() sends the whole payload as JSON in `content`, so the structured message wins.
  const sc = errOrRes?.structuredContent;
  const textItem = Array.isArray(errOrRes?.content)
    ? errOrRes.content.find((item) => typeof item?.text === "string" && item.text.trim())
    : null;
  const candidates = [
    errOrRes?.message,
    sc?.error?.message,
    sc?.error,
    sc?.message,
    textItem?.text,
  ];
  const raw = candidates.find((c) => typeof c === "string" && c.trim()) || "";
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized) {
    return normalized.length > POLL_ERROR_MAX_LENGTH
      ? `${normalized.slice(0, POLL_ERROR_MAX_LENGTH - 1).trimEnd()}…`
      : normalized;
  }
  if (errOrRes && errOrRes.isError) return "poll_events returned an error";
  return "Invalid poll response";
}

function recordPollFailure(message) {
  state.pollFailureCount += 1;
  state.pollError = message || null;
  if (state.pollFailureCount >= POLL_ERROR_THRESHOLD) {
    state.pollStale = true;
  }
  // While stale, a failure can change the error or attempt number in the warning.
  if (state.pollStale) render();
  else renderAboutDialog();
}

function getPollRetryAttempt() {
  return state.pollRetryStep + 1;
}

function getPollRetryDelayMs() {
  const delay = POLL_RETRY_BASE_DELAY_MS * 2 ** state.pollRetryStep;
  return Math.min(delay, POLL_RETRY_MAX_DELAY_MS);
}

// Hosts can fire several triggers at once, so they share one cooldown.
function retryPollNowIfStale() {
  if (!connected || !state.pollStale) return;
  const now = Date.now();
  const last = state.lastImmediateRetryAt;
  if (last !== null && now - last < POLL_IMMEDIATE_RETRY_COOLDOWN_MS) return;
  state.lastImmediateRetryAt = now;
  void pollOnce(true);
}

function runScheduledPoll() {
  if (state.pollStale && !state.pollInFlight) state.pollRetryStep += 1;
  void pollOnce(false);
}

function resetPollFailures() {
  const wasStale = state.pollStale;
  state.pollFailureCount = 0;
  state.pollError = null;
  state.pollStale = false;
  state.pollRetryStep = 0;
  state.lastImmediateRetryAt = null;
  state.lastPollSuccessAt = Date.now();
  return wasStale;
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
  const healthyDelay = hasActive ? POLL_ACTIVE_DELAY_MS : POLL_IDLE_DELAY_MS;
  const delay = state.pollStale ? getPollRetryDelayMs() : healthyDelay;
  state.pollTimer = setTimeout(runScheduledPoll, delay);
}

let codexListOnly = false;

async function fetchWorkers(conversationId) {
  const scope = conversationId ? { conversation_id: conversationId } : {};
  if (codexListOnly) return callServerTool("list_workers", scope);
  const workerId = state.activeWorkerId || undefined;
  const args = {
    ...scope,
    ...(workerId ? { worker_id: workerId } : {}),
    since_seq: workerId ? state.cursorByWorker.get(workerId) || 0 : 0,
  };
  if (typeof APP_HOST === "undefined" || APP_HOST !== "codex") {
    return callServerTool("poll_events", args);
  }
  // A Codex host can open a tab without advertising the UI extension. Keep
  // the thread-scoped worker list available when it omits app-only tools.
  try {
    return await callServerTool("poll_events", args);
  } catch (error) {
    if (tornDown) return;
    if (!/Unknown tool: poll_events/i.test(error.message)) throw error;
    codexListOnly = true;
    return callServerTool("list_workers", scope);
  }
}

async function pollOnce(force) {
  if (tornDown) return;
  if (state.pollInFlight) {
    if (force) state.pendingRepoll = true;
    return;
  }
  state.pollInFlight = true;
  state.pendingRepoll = false;
  const reqConvId = state.conversationId;
  try {
    const res = await fetchWorkers(reqConvId);
    if (tornDown) return;
    const isValidResponse =
      res &&
      !res.isError &&
      res.structuredContent &&
      typeof res.structuredContent === "object" &&
      !Array.isArray(res.structuredContent);
    if (isValidResponse) {
      if (reqConvId !== state.conversationId) {
        if (resetPollFailures()) render();
        else renderAboutDialog();
        return;
      }
      const wasStale = resetPollFailures();
      const prevStreamKey = state.lastStreamKey;
      mergePollResult(res.structuredContent, reqConvId);
      // Clear stale UI even if mergePollResult returned early without changing streamKey.
      if (wasStale && state.lastStreamKey === prevStreamKey) {
        render();
      }
    } else if (reqConvId === state.conversationId) {
      recordPollFailure(extractPollErrorMessage(res));
    }
  } catch (err) {
    if (reqConvId === state.conversationId) {
      recordPollFailure(extractPollErrorMessage(err));
    }
  } finally {
    state.pollInFlight = false;
    if (tornDown) {
      state.pendingRepoll = false;
    } else if (state.pendingRepoll) {
      state.pendingRepoll = false;
      void pollOnce(false);
    } else {
      scheduleNextPoll();
    }
  }
}
