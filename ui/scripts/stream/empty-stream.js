function createEmptyMessage(key, html) {
  const message = document.createElement("div");
  message.className = "empty";
  message.setAttribute("data-key", key);
  message.innerHTML = html;
  return message;
}

function renderEmptyStream() {
  if (!connected) {
    const initErr = state.initError;
    const connKey = initErr
      ? `__init_error__:${initErr.kind}:${initErr.title}:${initErr.guidance}`
      : "__connecting__";
    if (state.lastStreamKey === connKey) return;
    state.lastStreamKey = connKey;
    if (!initErr) {
      showInStream(createEmptyMessage(connKey, "Connecting…"));
      return;
    }
    const wrap = document.createElement("div");
    wrap.className = "empty empty-error";
    wrap.setAttribute("role", "alert");
    const title = document.createElement("div");
    title.className = "empty-error-title";
    title.textContent = initErr.title;
    const desc = document.createElement("div");
    desc.className = "empty-error-desc";
    desc.textContent = initErr.guidance;
    wrap.appendChild(title);
    wrap.appendChild(desc);
    showInStream(wrap);
    return;
  }

  const otherCount = state.availableConversations.length;
  const showBrowseFallback = !state.conversationId && otherCount > 0;
  const emptyKey = state.conversationId
    ? "__empty_scoped__"
    : showBrowseFallback
      ? `__empty_waiting__:${otherCount}`
      : "__empty_waiting__:0";
  if (state.lastStreamKey === emptyKey) return;
  state.lastStreamKey = emptyKey;

  if (typeof APP_HOST !== "undefined" && APP_HOST === "codex") {
    showInStream(createEmptyMessage(emptyKey, "Worker launches are unavailable in Codex."));
    return;
  }

  if (!state.conversationId) {
    const wrap = createEmptyMessage(
      "__empty_waiting__",
      "Waiting for sub-agents in this conversation. Ask the main agent to call <code>spawn_worker</code>, and workers will stream live here.",
    );
    if (showBrowseFallback) {
      const actions = document.createElement("div");
      actions.className = "empty-actions";
      const browseBtn = document.createElement("button");
      browseBtn.type = "button";
      browseBtn.className = "btn btn-ghost btn-sm empty-browse-btn";
      browseBtn.textContent = `Select another conversation (${otherCount})`;
      browseBtn.onclick = () => {
        state.showConversationPicker = true;
        render();
      };
      actions.appendChild(browseBtn);
      wrap.appendChild(actions);
    }
    showInStream(wrap);
    return;
  }

  showInStream(
    createEmptyMessage(
      emptyKey,
      "No workers in this conversation yet. Ask the main agent to call <code>spawn_worker</code>, and workers will stream live here.",
    ),
  );
}
