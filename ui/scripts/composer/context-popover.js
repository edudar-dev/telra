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
