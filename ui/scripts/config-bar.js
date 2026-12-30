function closePermPicker() {
  returnFocus(els.permPopover, els.permPickerBtn);
  state.permOpen = false;
  state.lastPermPopoverKey = "";
  els.permPopover.classList.remove("open");
  els.permPickerBtn.setAttribute("aria-expanded", "false");
}

function renderPermPopover(worker) {
  if (!state.permOpen || !worker) {
    els.permPopover.classList.remove("open");
    els.permPickerBtn.setAttribute("aria-expanded", "false");
    return;
  }
  els.permPopover.classList.add("open");
  els.permPickerBtn.setAttribute("aria-expanded", "true");
  const currentMode = worker.mode || "auto";
  // Rebuilding on every poll would drop keyboard focus.
  if (state.lastPermPopoverKey === currentMode) return;
  state.lastPermPopoverKey = currentMode;
  const hadFocus = els.permPopover.contains?.(document.activeElement);
  els.permPopover.innerHTML = popoverHeader("Local Permissions");
  for (const opt of PERMISSION_MODES) {
    const isSelected = currentMode === opt.mode;
    const row = document.createElement("button");
    row.type = "button";
    row.className = "perm-opt" + (isSelected ? " selected" : "");
    row.innerHTML = `
      <span class="perm-opt-left">
        ${opt.icon}
        <span class="perm-opt-text">
          <span class="perm-opt-title">${escapeHtml(opt.label)}</span>
          <span class="perm-opt-desc">${escapeHtml(opt.desc)}</span>
        </span>
      </span>
      <span class="perm-opt-check">${isSelected ? CHECK_SVG : ""}</span>
    `;
    row.onclick = (e) => {
      e.stopPropagation();
      closePermPicker();
      void applyConfig({ mode: opt.mode });
    };
    markMenuItem(row, isSelected);
    els.permPopover.appendChild(row);
  }
  if (hadFocus) focusMenuItem(els.permPopover, "checked");
}

function renderWarningsBar(worker) {
  if (state.initError) {
    els.warningsBar.style.display = "block";
    els.warningsBar.classList.add("error");
    els.warningsBar.setAttribute("role", "alert");
    els.warningsBar.textContent = formatInitErrorWarning(state.initError);
  } else if (state.pollStale) {
    els.warningsBar.style.display = "block";
    els.warningsBar.classList.remove("error");
    els.warningsBar.setAttribute("role", "status");
    const cause = state.pollError ? ` (${state.pollError})` : "";
    const reloadHint =
      getPollRetryDelayMs() >= POLL_RETRY_MAX_DELAY_MS ? " Close and reopen the Telra side pane if this persists." : "";
    els.warningsBar.textContent = `Polling disconnected — status may be stale${cause}. Retrying automatically (attempt ${getPollRetryAttempt()}).${reloadHint}`;
  } else {
    const parts = [];
    if (worker?.warnings && worker.warnings.length > 0) {
      parts.push(...worker.warnings.slice(-2));
    }
    if (state.conversationId && state.scopeSource === "auto") {
      parts.push(
        `Auto-attached to ${formatShortConvId(state.conversationId)} (no host scope). Use Switch to choose another conversation.`,
      );
    }
    if (parts.length > 0) {
      els.warningsBar.style.display = "block";
      els.warningsBar.classList.remove("error");
      els.warningsBar.setAttribute("role", "status");
      els.warningsBar.textContent = parts.join(" · ");
    } else {
      els.warningsBar.style.display = "none";
      els.warningsBar.classList.remove("error");
      els.warningsBar.removeAttribute("role");
    }
  }
}

function renderConfigBar(worker) {
  renderWarningsBar(worker);
  if (!worker) {
    els.configBar.style.display = "none";
    closePicker();
    closePermPicker();
    return;
  }
  els.configBar.style.display = "flex";
  const meta = findModelMeta(worker.model);
  const effortLabel = formatEffort(worker.thought_level || meta.defaultEffort);
  const modelNameHtml = meta.name.startsWith("Gemini ")
    ? `<span class="model-vendor">Gemini </span>${escapeHtml(meta.name.slice("Gemini ".length))}`
    : escapeHtml(meta.name);
  els.modelPickerLabel.innerHTML = `${sparkleSvg("trigger")}<span class="model-name">${modelNameHtml}</span> <span class="model-effort">${escapeHtml(effortLabel)}</span>`;
  els.modelPickerLabel.style.display = "inline-flex";
  els.modelPickerLabel.style.alignItems = "center";
  els.modelPickerLabel.style.gap = "6px";
  els.modelPickerBtn.setAttribute("aria-label", `${meta.name} ${effortLabel}`);
  els.modelPickerBtn.title = `${meta.name} ${effortLabel}`;
  const permMeta = findPermMeta(worker.mode || "auto");
  els.permPickerLabel.innerHTML = `${permMeta.smIcon}<span class="perm-label-text">${escapeHtml(permMeta.label)}</span>`;
  els.permPickerLabel.style.display = "inline-flex";
  els.permPickerLabel.style.alignItems = "center";
  els.permPickerLabel.style.gap = "5px";
  els.permPickerBtn.setAttribute("aria-label", `Local Permissions: ${permMeta.label}`);
  els.permPickerBtn.title = `Local Permissions: ${permMeta.label}`;
  state.lastConfigWorkerId = worker.worker_id;
  renderModelPopover(worker);
  renderPermPopover(worker);
}
