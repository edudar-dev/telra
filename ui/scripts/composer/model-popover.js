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
  const activeMeta = findModelMeta(worker.model);
  const activeEffort = (worker.thought_level || activeMeta.defaultEffort).toLowerCase();
  const popoverKey = `${activeMeta.id}:${activeEffort}`;
  if (!force && state.lastModelPopoverKey === popoverKey) {
    return;
  }
  state.lastModelPopoverKey = popoverKey;

  const hadFocus = els.modelPopover.contains?.(document.activeElement);
  els.modelPopover.innerHTML = popoverHeader("Model");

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
    flyout.innerHTML = popoverHeader("Thinking effort");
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
