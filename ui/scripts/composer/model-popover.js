function closePicker() {
  returnFocus(els.modelPopover, els.modelPickerBtn);
  state.pickerOpen = false;
  state.pickerModelId = null;
  state.lastModelPopoverKey = "";
  els.modelPopover.classList.remove("open");
  els.modelPickerBtn.setAttribute("aria-expanded", "false");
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
  const models = sessionModels(worker);
  const popoverKey = JSON.stringify([worker.model, worker.thought_level, worker.config_options]);
  const bottom = els.modelPopover.getBoundingClientRect?.().bottom;
  const stacked = bottom && window.matchMedia?.("(max-width: 440px)").matches && models.some((m) => m.efforts.length);
  if (bottom) {
    // On narrow panes the effort flyout sits above the model list.
    const available = bottom - 8;
    els.modelPopover.style.maxHeight = `${stacked ? available / 2 : available}px`;
  }
  if (!force && state.lastModelPopoverKey === popoverKey) {
    return;
  }
  state.lastModelPopoverKey = popoverKey;

  const hadFocus = els.modelPopover.contains?.(document.activeElement);
  els.modelPopover.innerHTML = models.length ? popoverHeader("Model") : "";
  const rows = document.createElement("div");
  rows.className = "model-rows";
  rows.setAttribute("role", "group");
  els.modelPopover.appendChild(rows);

  const flyout = document.createElement("div");
  flyout.className = "effort-flyout";
  flyout.setAttribute("role", "menu");
  const rowByModelId = new Map();

  const renderEfforts = (menu, efforts, selected, modelId, anchorRow) => {
    menu.innerHTML = popoverHeader("Thinking effort");
    let firstEffRow = null;
    for (const eff of efforts) {
      const isChecked = eff === selected;
      const effRow = document.createElement("button");
      effRow.type = "button";
      effRow.className = "popover-row" + (isChecked ? " active" : "");
      effRow.innerHTML = `
        <span class="popover-row-left"><span class="popover-row-name">${escapeHtml(eff.name)}</span></span>
        <span class="popover-row-right">${isChecked ? CHECK_SVG : ""}</span>
      `;
      effRow.onclick = (e) => {
        e.stopPropagation();
        closePicker();
        void applyConfig({ ...(modelId && { model: modelId }), thought_level: eff.value });
      };
      if (anchorRow) effRow.onkeydown = (e) => {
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
      menu.appendChild(effRow);
    }
    return firstEffRow;
  };

  if (!models.length) {
    const efforts = modelEfforts(worker, worker.model);
    renderEfforts(rows, efforts, efforts.find((e) => e.value === worker.thought_level));
    if (hadFocus) focusMenuItem(els.modelPopover, "checked");
    return;
  }

  const updateEffortFlyout = (modelId, anchorRow) => {
    for (const [id, r] of rowByModelId.entries()) {
      r.classList.toggle("hovered", id === modelId);
      if (r.getAttribute("aria-haspopup")) r.setAttribute("aria-expanded", id === modelId ? "true" : "false");
    }
    const flyoutModel = modelId ? models.find((m) => m.id === modelId) : null;
    if (!flyoutModel?.efforts.length) {
      flyout.classList.remove("open");
      flyout.innerHTML = "";
      return;
    }
    flyout.setAttribute("aria-label", `Thinking effort for ${flyoutModel.name}`);
    const firstEffRow = renderEfforts(flyout, flyoutModel.efforts, flyoutModel.effort, modelId, anchorRow);
    const offsetTop = anchorRow.offsetTop + (rows.offsetTop || 0) - (rows.scrollTop || 0);
    const desiredTop = Math.max(0, offsetTop - 4);
    flyout.style.top = `${desiredTop}px`;
    flyout.classList.add("open");
    if (stacked) flyout.style.maxHeight = `${els.modelPopover.getBoundingClientRect().top - 8}px`;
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

  for (const m of models) {
    const isActive = m.id === worker.model;
    const row = document.createElement("button");
    row.type = "button";
    row.className = "popover-row" + (isActive ? " active" : "");
    row.innerHTML = `
      <span class="popover-row-left">
        ${sparkleSvg(`opt-${rowByModelId.size}`)}
        <span class="popover-row-name">${escapeHtml(m.name)}</span>
        <span class="popover-row-effort">${escapeHtml(m.effort?.name ?? "")}</span>
      </span>
      <span class="popover-row-right">${isActive ? CHECK_SVG : m.efforts.length ? CHEVRON_SVG : ""}</span>
    `;
    markMenuItem(row, isActive);
    if (m.efforts.length) {
      row.setAttribute("aria-haspopup", "menu");
      row.setAttribute("aria-expanded", "false");
    }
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
      if (m.efforts.length && e.key === "ArrowRight") {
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
      void applyConfig({ model: m.id, ...(m.effort && { thought_level: m.effort.value }) });
    };
    rowByModelId.set(m.id, row);
    rows.appendChild(row);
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
