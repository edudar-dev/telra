function renderSwitcher() {
  els.switcher.innerHTML = "";
  const showSwitch = Boolean(
    state.conversationId && (state.scopeSource === "auto" || state.scopeSource === "manual"),
  );
  els.switchConvBtn.style.display = showSwitch ? "inline-flex" : "none";
  for (const w of getOpenWorkers()) {
    const workerName = w.name || w.worker_id;
    const tab = document.createElement("div");
    tab.className = "pill" + (w.worker_id === state.activeWorkerId ? " active" : "");
    tab.dataset.workerId = w.worker_id;

    const selectBtn = document.createElement("button");
    selectBtn.type = "button";
    selectBtn.className = "pill-select";
    const isStale = Boolean(state.pollStale);
    const statusDetail =
      w.last_seq !== undefined && w.last_seq !== null
        ? `${w.status} · seq ${w.last_seq}`
        : w.status;
    const tabLabel = isStale
      ? `${workerName} · ${statusDetail} (stale)`
      : `${workerName} · ${statusDetail}`;
    selectBtn.title = tabLabel;
    selectBtn.setAttribute("aria-label", tabLabel);
    if (w.worker_id === state.activeWorkerId) {
      selectBtn.setAttribute("aria-current", "true");
    }
    const badge = [w.model ? w.model.split("/").pop() : "", w.thought_level || ""]
      .filter(Boolean)
      .join("·");
    selectBtn.innerHTML = `
      <span class="dot ${escapeHtml(w.status)}${isStale ? " stale" : ""}"></span>
      <span>${escapeHtml(workerName)}</span>
      ${badge ? `<span class="pill-badge">${escapeHtml(badge)}</span>` : ""}
    `;
    selectBtn.onclick = () => {
      // Requests belong to the worker being left; the next poll brings this one's.
      if (w.worker_id !== state.activeWorkerId) state.pendingPermissions = [];
      state.activeWorkerId = w.worker_id;
      state.lastConfigWorkerId = null;
      closeContextPopover();
      render();
      void pollOnce(true);
    };

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "pill-close";
    closeBtn.title = `Close ${workerName}`;
    closeBtn.setAttribute("aria-label", `Close ${workerName}`);
    closeBtn.textContent = "×";
    closeBtn.onclick = (e) => {
      e.stopPropagation();
      void closeWorkerById(w.worker_id);
    };

    tab.appendChild(selectBtn);
    tab.appendChild(closeBtn);
    els.switcher.appendChild(tab);
  }
}

// The host already titles the pane, so an empty bar would only add a blank strip.
function renderTopbarVisibility() {
  const hasContent =
    els.switcher.children.length > 0 ||
    els.switchConvBtn.style.display !== "none" ||
    els.warningsBar.style.display !== "none";
  els.topbar.style.display = hasContent ? "" : "none";
}
