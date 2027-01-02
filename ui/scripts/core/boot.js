// ---- Wire UI Events ----
els.stream.addEventListener("click", (e) => {
  const wrapButton =
    e.target && typeof e.target.closest === "function" ? e.target.closest(".code-wrap-btn") : null;
  if (wrapButton) {
    toggleCodeWrap(wrapButton);
    return;
  }
  const link =
    e.target && typeof e.target.closest === "function" ? e.target.closest("a.file-ref") : null;
  if (!link) return;
  const url = link.getAttribute("data-file-href") || link.getAttribute("href");
  if (!url) return;
  if (connected) {
    e.preventDefault();
    void rpcRequest("ui/open-link", { url }).catch(() => {});
  }
});
els.steerBtn.addEventListener("click", () => void doSteer());
els.interruptBtn.addEventListener("click", () => void doInterrupt());
els.modelPickerBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  closePermPicker();
  closeContextPopover();
  closeMention();
  state.pickerOpen = !state.pickerOpen;
  state.pickerModelId = null;
  renderModelPopover(getActiveWorker(), true);
  // A click with no pointer comes from the keyboard or a screen reader.
  if (state.pickerOpen && e.detail === 0) focusMenuItem(els.modelPopover, "checked");
});
els.permPickerBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  closePicker();
  closeContextPopover();
  closeMention();
  state.permOpen = !state.permOpen;
  renderPermPopover(getActiveWorker());
  if (state.permOpen && e.detail === 0) focusMenuItem(els.permPopover, "checked");
});
els.contextUsage.addEventListener("click", (e) => {
  e.stopPropagation();
  closePicker();
  closePermPicker();
  closeMention();
  state.contextPopoverOpen = !state.contextPopoverOpen;
  renderContextPopover(getActiveWorker());
});
document.addEventListener("click", (e) => {
  if ((state.pickerOpen || state.permOpen) && !els.configBar.contains(e.target)) {
    closePicker();
    closePermPicker();
  }
  if (
    state.contextPopoverOpen &&
    !els.contextPopover.contains(e.target) &&
    !els.contextUsage.contains(e.target)
  ) {
    closeContextPopover();
  }
  if (state.mentionOpen && !els.mentionPopover.contains(e.target) && e.target !== els.promptInput) {
    closeMention();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (state.mentionOpen) closeMention();
    if (state.pickerOpen) closePicker();
    if (state.permOpen) closePermPicker();
    if (state.contextPopoverOpen) {
      closeContextPopover();
      if (els.contextUsage.style.display !== "none" && typeof els.contextUsage.focus === "function") {
        els.contextUsage.focus();
      }
    }
  }
});
els.switchConvBtn.addEventListener("click", () => detachConversation());
els.autoAttachDismissBtn.addEventListener("click", () => {
  state.autoAttachNoticeDismissed = true;
  render();
  // The button just disappeared; Switch is the control the notice pointed at.
  els.switchConvBtn.focus();
});
els.errorDismissBtn.addEventListener("click", () => {
  dismissError();
  if (!els.promptInput.disabled) els.promptInput.focus();
});
wirePickerKeys();
keepStreamBottomOnResize();
wireAboutDialog();

els.promptInput.addEventListener("input", () => {
  updateMentionFromInput();
  renderComposer(getActiveWorker());
});
els.promptInput.addEventListener("click", () => updateMentionFromInput());
els.promptInput.addEventListener("keydown", (e) => {
  if (codexListOnly) return;
  if (state.mentionOpen && state.mentionItems.length > 0) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      state.mentionIndex = (state.mentionIndex + 1) % state.mentionItems.length;
      renderMentionPopover();
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      state.mentionIndex =
        (state.mentionIndex - 1 + state.mentionItems.length) % state.mentionItems.length;
      renderMentionPopover();
      return;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      insertMention(state.mentionItems[state.mentionIndex]);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      closeMention();
      return;
    }
  }
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && e.shiftKey) {
    e.preventDefault();
    void doInterrupt();
  } else if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    void doSteer();
  }
});

// ---- Register Handlers Before Connect ----
function parseJsonObject(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractToolInputConversationId(params) {
  if (!params || typeof params !== "object") return "";
  const parsedArgs = parseJsonObject(params.arguments);
  const argsObj =
    parsedArgs ||
    (params.arguments && typeof params.arguments === "object" ? params.arguments : null);
  const candidates = [
    argsObj,
    argsObj && argsObj.Arguments,
    params.input,
    params.toolInput,
    params,
    params.hostContext,
  ];
  for (const candidate of candidates) {
    const id = extractConversationId(candidate);
    if (id) return id;
  }
  return "";
}

function extractToolResultConversationId(result, sc) {
  const direct = extractConversationId(sc) || extractConversationId(result);
  if (direct) return direct;
  const content =
    (result && Array.isArray(result.content) && result.content) ||
    (result && result.result && Array.isArray(result.result.content) && result.result.content) ||
    [];
  for (const item of content) {
    if (!item || typeof item !== "object" || item.type !== "text") continue;
    const id = extractConversationId(parseJsonObject(item.text));
    if (id) return id;
  }
  return "";
}

handlers.ontoolinput = (params) => {
  const convId = extractToolInputConversationId(params);
  if (!convId) return;
  const prevSource = state.scopeSource;
  if (setConversationScope(convId, "host") || prevSource !== state.scopeSource) {
    render();
    if (connected) void pollOnce(true);
  }
};
handlers.ontoolresult = (result) => {
  const sc =
    (result && result.structuredContent) ||
    (result && result.result && result.result.structuredContent) ||
    null;
  const convId = extractToolResultConversationId(result, sc);
  if (convId) {
    const prevSource = state.scopeSource;
    const switched = setConversationScope(convId, "host");
    if (sc && extractConversationId(sc)) {
      mergePollResult(sc);
    } else if (switched || prevSource !== state.scopeSource) {
      render();
    }
    if ((switched || prevSource !== state.scopeSource) && connected) void pollOnce(true);
    return;
  }
  if (!sc) return;
  if (
    Object.prototype.hasOwnProperty.call(sc, "conversation_id") &&
    sc.conversation_id === null
  ) {
    if (state.scopeSource === "host") {
      state.conversationId = null;
      state.scopeSource = null;
      state.showConversationPicker = false;
      state.lastFocusSeq = null;
      clearConversationCache();
    } else if (state.conversationId) {
      return;
    }
  }
  mergePollResult(sc);
};
handlers.onhostcontextchanged = (ctx) => {
  const convId = extractConversationId(ctx) || extractConversationId(ctx && ctx.hostContext);
  const prevSource = state.scopeSource;
  if (convId && (setConversationScope(convId, "host") || prevSource !== state.scopeSource)) {
    render();
    if (connected) void pollOnce(true);
    return;
  }
  render();
  retryPollNowIfStale();
};

window.addEventListener("focus", () => retryPollNowIfStale());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") retryPollNowIfStale();
});

handlers.onteardown = () => {
  clearTimeout(state.pollTimer);
  clearInterval(liveTimer);
};

async function boot() {
  let stage = "init";
  try {
    const appVersion = typeof APP_VERSION === "string" && APP_VERSION ? APP_VERSION : "0.0.0";
    const initParams = {
      protocolVersion: "2026-01-26",
      appInfo: { name: "telra", version: appVersion },
      appCapabilities: {},
    };
    stage = "connect";
    const init = await rpcRequest("ui/initialize", initParams);
    if (tornDown) return;
    stage = "init";
    state.initError = null;
    hostCapabilities = (init && init.hostCapabilities) || {};
    hostContext = {};
    if (init && init.serverInfo && typeof init.serverInfo.version === "string" && init.serverInfo.version.trim()) {
      mergeServerDiagnostics({ mcp_version: init.serverInfo.version });
    }
    applyHostContext((init && init.hostContext) || {});
    const initConvId = extractConversationId(hostContext) || extractConversationId(init);
    if (initConvId) {
      setConversationScope(initConvId, "host");
    }
    rpcNotify("ui/notifications/initialized", {});
    connected = true;
    render();
    void pollOnce(true);
  } catch (err) {
    state.initError = createInitError(stage, err);
    render();
  }
}

const liveTimer = setInterval(updateLiveTimers, 1000);
void boot();
