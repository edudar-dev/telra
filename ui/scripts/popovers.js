// Focus must not be left inside a menu that is about to be hidden.
function returnFocus(popover, button) {
  if (popover.contains?.(document.activeElement)) button.focus();
}

function closePicker() {
  returnFocus(els.modelPopover, els.modelPickerBtn);
  state.pickerOpen = false;
  state.pickerModelId = null;
  state.lastModelPopoverKey = "";
  els.modelPopover.classList.remove("open");
  els.modelPickerBtn.setAttribute("aria-expanded", "false");
}

function closePermPicker() {
  returnFocus(els.permPopover, els.permPickerBtn);
  state.permOpen = false;
  state.lastPermPopoverKey = "";
  els.permPopover.classList.remove("open");
  els.permPickerBtn.setAttribute("aria-expanded", "false");
}

// The items of a menu itself, not of a submenu nested in it.
function menuItems(menu) {
  return Array.from(menu.children || []).filter((el) =>
    el.getAttribute?.("role")?.startsWith("menuitem"),
  );
}

function focusMenuItem(menu, which) {
  const items = menuItems(menu);
  const target =
    which === "last"
      ? items[items.length - 1]
      : items.find((el) => el.getAttribute("aria-checked") === "true") || items[0];
  target?.focus?.();
}

function handleMenuKeys(e) {
  const menu = e.target.closest?.('[role="menu"]');
  if (!menu) return;
  const items = menuItems(menu);
  const index = items.indexOf(e.target);
  if (index < 0) return;
  const nextIndex = {
    ArrowDown: index + 1,
    ArrowUp: index - 1,
    Home: 0,
    End: items.length - 1,
  }[e.key];
  if (nextIndex === undefined) return;
  e.preventDefault();
  items[(nextIndex + items.length) % items.length].focus();
}

function wirePickerKeys() {
  const pickers = [
    { popover: els.modelPopover, button: els.modelPickerBtn, close: closePicker },
    { popover: els.permPopover, button: els.permPickerBtn, close: closePermPicker },
  ];
  for (const { popover, button, close } of pickers) {
    popover.addEventListener("keydown", (e) => {
      // Focus returns to the button first, so Tab moves on from there.
      if (e.key === "Tab") close();
      else handleMenuKeys(e);
    });
    button.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      if (button.getAttribute("aria-expanded") !== "true") button.click();
      focusMenuItem(popover, e.key === "ArrowUp" ? "last" : "checked");
    });
  }
}

const POPOVER_HEADER = (title) =>
  `<div class="popover-header" aria-hidden="true"><span>${title}</span></div>`;

function markMenuItem(row, checked) {
  row.setAttribute("role", "menuitemradio");
  row.setAttribute("aria-checked", checked ? "true" : "false");
  row.setAttribute("tabindex", "-1");
}

function parseContextUsage(worker) {
  const usage = worker?.context_usage;
  if (
    usage &&
    typeof usage.used === "number" &&
    Number.isFinite(usage.used) &&
    usage.used >= 0 &&
    typeof usage.size === "number" &&
    Number.isFinite(usage.size) &&
    usage.size >= 1
  ) {
    const rawPct = (usage.used / usage.size) * 100;
    const pct = Math.round(rawPct);
    const fillPct = Math.min(100, Math.max(0, rawPct));
    const level =
      rawPct >= CONTEXT_USAGE_HIGH_PCT
        ? "high"
        : rawPct >= CONTEXT_USAGE_WARN_PCT
          ? "warn"
          : "normal";
    const free = Math.max(0, usage.size - usage.used);
    const valueText = `${usage.used.toLocaleString()} / ${usage.size.toLocaleString()} tokens (${pct}%)`;
    return {
      used: usage.used,
      size: usage.size,
      free,
      pct,
      fillPct,
      level,
      valueText,
    };
  }
  return null;
}

function closeContextPopover() {
  state.contextPopoverOpen = false;
  state.lastContextPopoverKey = "";
  if (els.contextPopover) {
    els.contextPopover.classList.remove("open");
    els.contextPopover.innerHTML = "";
    delete els.contextPopover.dataset.level;
  }
  if (els.contextUsage) {
    els.contextUsage.setAttribute("aria-expanded", "false");
  }
}

function renderContextPopover(worker) {
  const parsed = parseContextUsage(worker);
  if (!state.contextPopoverOpen || !parsed || !els.contextPopover) {
    closeContextPopover();
    return;
  }
  const popoverKey = `${parsed.used}:${parsed.size}:${parsed.level}`;
  const isOpen = els.contextPopover.classList.contains("open");
  if (isOpen && state.lastContextPopoverKey === popoverKey) {
    return;
  }
  state.lastContextPopoverKey = popoverKey;
  els.contextPopover.classList.add("open");
  els.contextPopover.dataset.level = parsed.level;
  if (els.contextUsage) {
    els.contextUsage.setAttribute("aria-expanded", "true");
  }
  const usedLabel = formatCompactTokens(parsed.used);
  const sizeLabel = formatCompactTokens(parsed.size);
  const freeLabel = formatCompactTokens(parsed.free);
  const existingSegment =
    typeof els.contextPopover.querySelector === "function"
      ? els.contextPopover.querySelector(".context-bar-segment")
      : null;
  if (existingSegment) {
    const pctEl = els.contextPopover.querySelector(".context-popover-pct");
    const totalEl = els.contextPopover.querySelector(".context-popover-total");
    const meterEl = els.contextPopover.querySelector(".context-bar-track");
    const usedEl = els.contextPopover.querySelector('[data-context-value="used"]');
    const freeEl = els.contextPopover.querySelector('[data-context-value="free"]');
    if (pctEl) pctEl.textContent = `${parsed.pct}% used`;
    if (totalEl) totalEl.textContent = `${usedLabel} of ${sizeLabel} tokens`;
    if (meterEl) {
      meterEl.setAttribute("aria-valuenow", String(Math.round(parsed.fillPct)));
      meterEl.setAttribute("aria-valuetext", parsed.valueText);
    }
    existingSegment.style.width = `${parsed.fillPct.toFixed(1)}%`;
    if (usedEl) usedEl.textContent = usedLabel;
    if (freeEl) freeEl.textContent = freeLabel;
    return;
  }
  els.contextPopover.innerHTML = `
    <div class="context-popover-title">Context Window</div>
    <div class="context-popover-summary">
      <span class="context-popover-pct">${parsed.pct}% used</span>
      <span class="context-popover-total">${escapeHtml(usedLabel)} of ${escapeHtml(sizeLabel)} tokens</span>
    </div>
    <div class="context-bar-track" role="meter" aria-label="Context usage" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(parsed.fillPct)}" aria-valuetext="${escapeHtml(parsed.valueText)}">
      <div class="context-bar-segment" style="width:${parsed.fillPct.toFixed(1)}%"></div>
    </div>
    <div class="context-popover-rows">
      <div class="context-popover-row">
        <span class="context-popover-label"><span class="context-legend-dot used" aria-hidden="true"></span><span>Used</span></span>
        <span class="context-popover-value" data-context-value="used">${escapeHtml(usedLabel)}</span>
      </div>
      <div class="context-popover-row">
        <span class="context-popover-label"><span class="context-legend-dot free" aria-hidden="true"></span><span>Free</span></span>
        <span class="context-popover-value" data-context-value="free">${escapeHtml(freeLabel)}</span>
      </div>
    </div>
  `;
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
  els.permPopover.innerHTML = POPOVER_HEADER("Local Permissions");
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

function renderModelPopover(worker, force = false) {
  if (!state.pickerOpen || !worker) {
    state.lastModelPopoverKey = "";
    els.modelPopover.classList.remove("open");
    els.modelPickerBtn.setAttribute("aria-expanded", "false");
    return;
  }
  els.modelPopover.classList.add("open");
  els.modelPickerBtn.setAttribute("aria-expanded", "true");
  const activeMeta = findModelMeta(worker.model);
  const activeEffort = (worker.thought_level || activeMeta.defaultEffort).toLowerCase();
  const popoverKey = `${activeMeta.id}:${activeEffort}`;
  if (!force && state.lastModelPopoverKey === popoverKey) {
    return;
  }
  state.lastModelPopoverKey = popoverKey;

  const hadFocus = els.modelPopover.contains?.(document.activeElement);
  els.modelPopover.innerHTML = POPOVER_HEADER("Model");

  const flyout = document.createElement("div");
  flyout.className = "effort-flyout";
  flyout.setAttribute("role", "menu");
  const rowByModelId = new Map();

  const updateEffortFlyout = (modelId, anchorRow) => {
    for (const [id, r] of rowByModelId.entries()) {
      r.classList.toggle("hovered", id === modelId);
      r.setAttribute("aria-expanded", id === modelId ? "true" : "false");
    }
    const flyoutModel = modelId ? GEMINI_MODELS.find((m) => m.id === modelId) : null;
    if (!flyoutModel) {
      flyout.classList.remove("open");
      flyout.innerHTML = "";
      return;
    }
    const checkedEffort =
      flyoutModel.id === activeMeta.id ? activeEffort : flyoutModel.defaultEffort;
    flyout.setAttribute("aria-label", `Thinking effort for ${flyoutModel.name}`);
    flyout.innerHTML = POPOVER_HEADER("Thinking effort");
    let firstEffRow = null;
    for (const eff of flyoutModel.efforts) {
      const isChecked = eff === checkedEffort;
      const effRow = document.createElement("button");
      effRow.type = "button";
      effRow.className = "popover-row" + (isChecked ? " active" : "");
      effRow.innerHTML = `
        <span class="popover-row-left"><span class="popover-row-name">${escapeHtml(formatEffort(eff))}</span></span>
        <span class="popover-row-right">${isChecked ? CHECK_SVG : ""}</span>
      `;
      effRow.onclick = (e) => {
        e.stopPropagation();
        closePicker();
        void applyConfig({ model: flyoutModel.id, thought_level: eff });
      };
      effRow.onkeydown = (e) => {
        if (e.key === "ArrowLeft" || e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (anchorRow && typeof anchorRow.focus === "function") {
            anchorRow.focus();
          }
          // Focusing the model row opens its submenu again.
          updateEffortFlyout(null, null);
        }
      };
      markMenuItem(effRow, isChecked);
      if (!firstEffRow) firstEffRow = effRow;
      flyout.appendChild(effRow);
    }
    const offsetTop = typeof anchorRow?.offsetTop === "number" ? anchorRow.offsetTop : 0;
    const desiredTop = Math.max(0, offsetTop - 4);
    flyout.style.top = `${desiredTop}px`;
    flyout.classList.add("open");
    if (
      typeof flyout.getBoundingClientRect === "function" &&
      typeof els.modelPopover.getBoundingClientRect === "function" &&
      typeof window !== "undefined" &&
      Number.isFinite(window.innerHeight) &&
      window.innerHeight > 0
    ) {
      const popoverRect = els.modelPopover.getBoundingClientRect();
      const flyoutRect = flyout.getBoundingClientRect();
      const clientTop = els.modelPopover.clientTop || 0;
      const originTop = popoverRect.top + clientTop;
      const margin = 8;
      const minViewportTop = Math.ceil(margin - originTop);
      const maxViewportTop = Math.floor(
        Math.min(popoverRect.bottom, window.innerHeight - margin) - flyoutRect.height - originTop,
      );
      const alignedTop = Math.max(-clientTop, desiredTop);
      const clampedTop = Math.max(minViewportTop, Math.min(alignedTop, maxViewportTop));
      flyout.style.top = `${clampedTop}px`;
    }
    return firstEffRow;
  };

  for (const m of GEMINI_MODELS) {
    const isActive = m.id === activeMeta.id;
    const targetEffort = isActive ? activeEffort : m.defaultEffort;
    const shownEffort = formatEffort(targetEffort);
    const row = document.createElement("button");
    row.type = "button";
    row.className = "popover-row" + (isActive ? " active" : "");
    row.innerHTML = `
      <span class="popover-row-left">
        ${sparkleSvg(`opt-${m.id}`)}
        <span class="popover-row-name">${escapeHtml(m.name)}</span>
        <span class="popover-row-effort">${escapeHtml(shownEffort)}</span>
      </span>
      <span class="popover-row-right">${isActive ? CHECK_SVG : CHEVRON_SVG}</span>
    `;
    markMenuItem(row, isActive);
    row.setAttribute("aria-haspopup", "menu");
    row.setAttribute("aria-expanded", "false");
    row.onmouseenter = () => {
      if (flyout.contains?.(document.activeElement)) return;
      state.pickerModelId = m.id;
      updateEffortFlyout(m.id, row);
    };
    row.onfocus = () => {
      state.pickerModelId = m.id;
      updateEffortFlyout(m.id, row);
    };
    row.onkeydown = (e) => {
      if (e.key === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        state.pickerModelId = m.id;
        const firstEffRow = updateEffortFlyout(m.id, row);
        if (firstEffRow && typeof firstEffRow.focus === "function") {
          firstEffRow.focus();
        }
      }
    };
    row.onclick = (e) => {
      e.stopPropagation();
      closePicker();
      void applyConfig({ model: m.id, thought_level: targetEffort });
    };
    rowByModelId.set(m.id, row);
    els.modelPopover.appendChild(row);
  }

  els.modelPopover.appendChild(flyout);
  els.modelPopover.onmouseleave = () => {
    if (flyout.contains?.(document.activeElement)) return;
    state.pickerModelId = null;
    updateEffortFlyout(null, null);
  };
  if (state.pickerModelId && rowByModelId.has(state.pickerModelId)) {
    updateEffortFlyout(state.pickerModelId, rowByModelId.get(state.pickerModelId));
  }
  if (hadFocus) focusMenuItem(els.modelPopover, "checked");
}

function closeMention() {
  state.mentionOpen = false;
  state.mentionItems = [];
  state.mentionStart = -1;
  state.mentionQuery = "";
  state.mentionIndex = 0;
  els.mentionPopover.classList.remove("open");
}

function insertMention(candidate) {
  const el = els.promptInput;
  const value = el.value;
  const start = state.mentionStart;
  const cursor = el.selectionStart ?? value.length;
  if (start < 0) return;
  const replacement = `@${candidate.insertToken || candidate.name} `;
  el.value = value.slice(0, start) + replacement + value.slice(cursor);
  const nextPos = start + replacement.length;
  el.focus();
  el.setSelectionRange(nextPos, nextPos);
  closeMention();
  renderComposer(getActiveWorker());
}

function renderMentionPopover() {
  if (!state.mentionOpen || state.mentionItems.length === 0) {
    els.mentionPopover.classList.remove("open");
    return;
  }
  els.mentionPopover.innerHTML = "";
  els.mentionPopover.classList.add("open");
  state.mentionItems.forEach((c, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mention-item" + (idx === state.mentionIndex ? " active" : "");
    btn.innerHTML = `
      <span class="mention-item-left">
        <span class="dot ${escapeHtml(c.status)}"></span>
        <span class="mention-item-name">@${escapeHtml(c.name)}</span>
      </span>
      <span class="mention-item-id">${escapeHtml(c.id)}</span>
    `;
    btn.onmousedown = (e) => {
      e.preventDefault();
      insertMention(c);
    };
    els.mentionPopover.appendChild(btn);
  });
}

function updateMentionFromInput() {
  const el = els.promptInput;
  const cursor = el.selectionStart ?? el.value.length;
  const before = el.value.slice(0, cursor);
  const match = before.match(/(?:^|\s)@([^\s@]*)$/);
  if (!match) {
    closeMention();
    return;
  }
  const query = match[1];
  const start = cursor - query.length - 1;
  const items = getMentionCandidates(query, state.workers, state.activeWorkerId);
  if (items.length === 0) {
    closeMention();
    return;
  }
  state.mentionOpen = true;
  state.mentionQuery = query;
  state.mentionStart = start;
  state.mentionItems = items;
  if (state.mentionIndex >= items.length) state.mentionIndex = 0;
  renderMentionPopover();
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
