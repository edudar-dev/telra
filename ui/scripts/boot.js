// ---- Wire UI Events ----
els.stream.addEventListener("click", (e) => {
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
});
els.permPickerBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  closePicker();
  closeContextPopover();
  closeMention();
  state.permOpen = !state.permOpen;
  renderPermPopover(getActiveWorker());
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

els.promptInput.addEventListener("input", () => {
  updateMentionFromInput();
  renderComposer(getActiveWorker());
});
els.promptInput.addEventListener("click", () => updateMentionFromInput());
els.promptInput.addEventListener("keydown", (e) => {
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
handlers.ontoolinput = (params) => {
  const convId = extractConversationId(params && params.arguments) || extractConversationId(params);
  if (!convId) return;
  const prevSource = state.scopeSource;
  if (setConversationScope(convId, "host")) {
    render();
    if (connected) void pollOnce(true);
  } else if (prevSource !== state.scopeSource) {
    render();
  }
};
handlers.ontoolresult = (result) => {
  if (result && result.structuredContent) {
    const sc = result.structuredContent;
    const convId = extractConversationId(sc);
    if (convId) {
      const switched = setConversationScope(convId, "host");
      mergePollResult(sc);
      if (switched && connected) void pollOnce(true);
      return;
    }
    if (
      Object.prototype.hasOwnProperty.call(sc, "conversation_id") &&
      sc.conversation_id === null
    ) {
      if (state.scopeSource === "host") {
        state.conversationId = null;
        state.scopeSource = null;
        state.showConversationPicker = false;
        clearConversationCache();
      } else if (state.conversationId) {
        return;
      }
    }
    mergePollResult(sc);
  }
};
handlers.onhostcontextchanged = (ctx) => {
  const convId = extractConversationId(ctx);
  if (convId && setConversationScope(convId, "host")) {
    render();
    if (connected) void pollOnce(true);
    return;
  }
  render();
};

async function boot() {
  try {
    const init = await rpcRequest("ui/initialize", {
      protocolVersion: "2026-01-26",
      appInfo: { name: "tether", version: "0.1.0" },
      appCapabilities: {},
    });
    connected = true;
    state.initError = null;
    hostCapabilities = (init && init.hostCapabilities) || {};
    hostContext = {};
    applyHostContext((init && init.hostContext) || {});
    const initConvId = extractConversationId(hostContext);
    if (initConvId) {
      setConversationScope(initConvId, "host");
    }
    rpcNotify("ui/notifications/initialized", {});
    render();
    void pollOnce(true);
  } catch (err) {
    state.initError = `Init failed: ${err.message}`;
    render();
  }
}

setInterval(updateLiveTimers, 1000);
void boot();
