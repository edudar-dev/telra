function renderComposer(worker) {
  const showPicker = isConversationPickerVisible(worker);
  els.composerWrap.style.display = showPicker ? "none" : "";
  els.promptInput.disabled = showPicker;
  if (showPicker) {
    closeMention();
    els.steerBtn.disabled = true;
    els.interruptBtn.disabled = true;
    return;
  }

  const hasPending = state.pendingPermissions.length > 0;
  const hasInput = Boolean(els.promptInput.value.trim());
  const disabled = !worker || worker.status === "closed" || !hasInput;
  const mention = parseLeadingMention(els.promptInput.value || "", state.workers);
  const canMessage = Boolean(hostCapabilities.message);

  if (mention && mention.kind === "main") {
    els.steerBtn.className = "btn btn-primary composer-icon-btn";
    els.steerBtn.title = "Send → @main (Enter)";
    els.steerBtn.setAttribute("aria-label", "Send to @main");
    els.steerBtn.disabled = !canMessage || !mention.body;
    els.interruptBtn.disabled = true;
    els.promptInput.placeholder = "Send message to main chat…";
  } else if (mention && mention.kind === "ambiguous") {
    els.steerBtn.className = "btn btn-warn composer-icon-btn";
    els.steerBtn.title = "Ambiguous @ mention";
    els.steerBtn.setAttribute("aria-label", "Ambiguous @ mention");
    els.steerBtn.disabled = false;
    els.interruptBtn.disabled = true;
    els.promptInput.placeholder = "Multiple workers share this name — pick a worker ID…";
  } else if (
    mention &&
    mention.kind === "worker" &&
    worker &&
    mention.worker.worker_id !== worker.worker_id
  ) {
    const target = mention.worker;
    const isBusy = target.status === "running" || target.status === "steering";
    const actionLabel = `${isBusy ? "Steer" : "Send"} → @${mention.label}`;
    els.steerBtn.className = "btn btn-primary composer-icon-btn";
    els.steerBtn.title = `${actionLabel} (Enter)`;
    els.steerBtn.setAttribute("aria-label", actionLabel);
    els.steerBtn.disabled = !mention.body;
    els.interruptBtn.disabled = !mention.body;
    els.promptInput.placeholder = `Message @${mention.label} (Enter) or interrupt & send (⌘⇧Enter)…`;
  } else {
    els.steerBtn.disabled = disabled;
    els.interruptBtn.disabled = disabled;
    if (hasPending) {
      els.steerBtn.className = "btn btn-warn composer-icon-btn";
      els.steerBtn.title = "Deny & Steer (Enter)";
      els.steerBtn.setAttribute("aria-label", "Deny & Steer");
      els.promptInput.placeholder = "Permission open — Enter denies & steers…";
    } else {
      els.steerBtn.className = "btn btn-primary composer-icon-btn";
      els.steerBtn.title = "Steer (Enter)";
      els.steerBtn.setAttribute("aria-label", "Steer");
      els.promptInput.placeholder =
        "Steer active worker mid-turn (Enter) or Interrupt & Send (⌘⇧Enter)…";
    }
  }
}

const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * 7;

function renderContextUsage(worker) {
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
    const valueText = `${usage.used.toLocaleString()} / ${usage.size.toLocaleString()} tokens (${pct}%)`;
    const label = `Context usage: ${valueText}`;
    const offset = CONTEXT_RING_CIRCUMFERENCE * (1 - fillPct / 100);
    els.contextUsage.style.display = "";
    els.contextUsage.dataset.level = level;
    els.contextUsage.title = label;
    els.contextUsage.setAttribute("aria-label", "Context usage");
    els.contextUsage.setAttribute("aria-valuenow", String(Math.round(fillPct)));
    els.contextUsage.setAttribute("aria-valuetext", valueText);
    els.contextUsageFill.style.strokeDasharray = CONTEXT_RING_CIRCUMFERENCE.toFixed(2);
    els.contextUsageFill.style.strokeDashoffset = offset.toFixed(2);
    els.contextUsageFill.style.strokeOpacity = fillPct > 0 ? "" : "0";
    return;
  }
  els.contextUsage.style.display = "none";
  delete els.contextUsage.dataset.level;
  els.contextUsage.removeAttribute("title");
  els.contextUsage.removeAttribute("aria-label");
  els.contextUsage.setAttribute("aria-valuenow", "0");
  els.contextUsage.removeAttribute("aria-valuetext");
  els.contextUsageFill.style.strokeDasharray = CONTEXT_RING_CIRCUMFERENCE.toFixed(2);
  els.contextUsageFill.style.strokeDashoffset = CONTEXT_RING_CIRCUMFERENCE.toFixed(2);
  els.contextUsageFill.style.strokeOpacity = "0";
}

async function resolvePermission(workerId, requestId, decision) {
  try {
    const res = await callServerTool("resolve_permission", {
      worker_id: workerId,
      request_id: requestId,
      decision,
    });
    if (res && res.isError) {
      showToast(res.content?.[0]?.text || `Permission ${decision} failed`);
    } else {
      showToast(`Permission ${decision}`);
    }
    void pollOnce(true);
  } catch (err) {
    showToast(`Failed: ${err.message}`);
  }
}

async function doSteer() {
  const worker = getActiveWorker();
  const rawPrompt = els.promptInput.value.trim();
  if (!rawPrompt) return;
  const mention = parseLeadingMention(rawPrompt, state.workers);

  if (mention && mention.kind === "ambiguous") {
    const ids = mention.candidates.map((c) => c.worker_id).join(", ");
    showToast(`Ambiguous @${mention.target} (${ids})`);
    return;
  }

  if (mention && mention.kind === "main") {
    if (!hostCapabilities.message) {
      showToast("Main chat messaging is unavailable");
      return;
    }
    if (!mention.body) {
      showToast("Add a message after @main");
      return;
    }
    els.promptInput.value = "";
    renderComposer(worker);
    try {
      await sendToMain(mention.body);
      showToast("Sent to @main");
    } catch (err) {
      els.promptInput.value = rawPrompt;
      renderComposer(worker);
      showToast(`Send failed: ${err.message}`);
    }
    return;
  }

  if (
    mention &&
    mention.kind === "worker" &&
    worker &&
    mention.worker.worker_id !== worker.worker_id
  ) {
    if (!mention.body) {
      showToast(`Add a message after @${mention.label}`);
      return;
    }
    const target = mention.worker;
    const isBusy = target.status === "running" || target.status === "steering";
    els.promptInput.value = "";
    renderComposer(worker);
    try {
      const res = await callServerTool("follow_up_worker", {
        worker_id: target.worker_id,
        prompt: mention.body,
        interrupt: false,
      });
      if (res && res.isError) {
        els.promptInput.value = rawPrompt;
        renderComposer(worker);
        const errText = res.content?.[0]?.text || "";
        if (errText.includes("PERMISSION_PENDING")) {
          showToast(`@${mention.label} has a pending permission`);
        } else {
          showToast(errText || `Failed to message @${mention.label}`);
        }
      } else {
        showToast(isBusy ? `Steered @${mention.label}` : `Sent to @${mention.label}`);
      }
      void pollOnce(true);
    } catch (err) {
      els.promptInput.value = rawPrompt;
      renderComposer(worker);
      showToast(`Error: ${err.message}`);
    }
    return;
  }

  if (!worker) return;
  let prompt = rawPrompt;
  if (mention && mention.kind === "worker" && mention.worker.worker_id === worker.worker_id) {
    if (!mention.body) {
      showToast(`Add a message after @${mention.label}`);
      return;
    }
    prompt = mention.body;
  }

  const denyPending = state.pendingPermissions.length > 0;
  els.promptInput.value = "";
  renderComposer(worker);
  try {
    const res = await callServerTool("steer_worker", {
      worker_id: worker.worker_id,
      prompt,
      deny_pending_and_steer: denyPending,
    });
    if (res && res.isError) {
      els.promptInput.value = rawPrompt;
      renderComposer(getActiveWorker());
      showToast(res.content?.[0]?.text || "Steer rejected");
    } else {
      showToast(denyPending ? "Denied & steered" : "Steer queued");
    }
    void pollOnce(true);
  } catch (err) {
    els.promptInput.value = rawPrompt;
    renderComposer(getActiveWorker());
    showToast(`Error: ${err.message}`);
  }
}

async function doInterrupt() {
  const worker = getActiveWorker();
  const rawPrompt = els.promptInput.value.trim();
  if (!rawPrompt) return;
  const mention = parseLeadingMention(rawPrompt, state.workers);

  if (mention && mention.kind === "ambiguous") {
    const ids = mention.candidates.map((c) => c.worker_id).join(", ");
    showToast(`Ambiguous @${mention.target} (${ids})`);
    return;
  }

  if (mention && mention.kind === "main") {
    await doSteer();
    return;
  }

  if (
    mention &&
    mention.kind === "worker" &&
    worker &&
    mention.worker.worker_id !== worker.worker_id
  ) {
    if (!mention.body) {
      showToast(`Add a message after @${mention.label}`);
      return;
    }
    const target = mention.worker;
    els.promptInput.value = "";
    renderComposer(worker);
    try {
      const res = await callServerTool("interrupt_worker", {
        worker_id: target.worker_id,
        prompt: mention.body,
      });
      if (res && res.isError) {
        els.promptInput.value = rawPrompt;
        renderComposer(getActiveWorker());
        showToast(res.content?.[0]?.text || `Interrupt failed for @${mention.label}`);
      } else {
        showToast(`Interrupted & sent to @${mention.label}`);
      }
      void pollOnce(true);
    } catch (err) {
      els.promptInput.value = rawPrompt;
      renderComposer(getActiveWorker());
      showToast(`Error: ${err.message}`);
    }
    return;
  }

  if (!worker) return;
  let prompt = rawPrompt;
  if (mention && mention.kind === "worker" && mention.worker.worker_id === worker.worker_id) {
    if (!mention.body) {
      showToast(`Add a message after @${mention.label}`);
      return;
    }
    prompt = mention.body;
  }

  els.promptInput.value = "";
  renderComposer(worker);
  try {
    const res = await callServerTool("interrupt_worker", {
      worker_id: worker.worker_id,
      prompt,
    });
    if (res && res.isError) {
      els.promptInput.value = rawPrompt;
      renderComposer(getActiveWorker());
      showToast(res.content?.[0]?.text || "Interrupt failed");
    } else {
      showToast("Interrupted & sent");
    }
    void pollOnce(true);
  } catch (err) {
    els.promptInput.value = rawPrompt;
    renderComposer(getActiveWorker());
    showToast(`Error: ${err.message}`);
  }
}

async function applyConfig(override) {
  const worker = getActiveWorker();
  if (!worker) return;
  const payload = { worker_id: worker.worker_id, ...(override || {}) };
  try {
    const res = await callServerTool("set_worker_config", payload);
    if (res && res.isError) {
      showToast(res.content?.[0]?.text || "Config update failed");
    } else {
      const warnings = res?.structuredContent?.warnings || [];
      if (warnings.length > 0) {
        showToast(warnings[0]);
      } else {
        showToast("Config updated");
      }
    }
    void pollOnce(true);
  } catch (err) {
    showToast(`Config failed: ${err.message}`);
  }
}

async function closeWorkerById(workerId) {
  const worker = state.workers.find((w) => w.worker_id === workerId);
  if (!worker || worker.status === "closed") return;
  try {
    const res = await callServerTool("close_worker", { worker_id: workerId });
    if (res && res.isError) {
      showToast(res.content?.[0]?.text || "Close failed");
    } else {
      const current = state.workers.find((w) => w.worker_id === workerId);
      if (current) current.status = "closed";
      const openWorkers = getOpenWorkers();
      if (state.activeWorkerId === workerId) {
        state.activeWorkerId = openWorkers[0]?.worker_id || null;
        state.lastConfigWorkerId = null;
        state.pendingPermissions = [];
        closePicker();
        closePermPicker();
      }
      render();
      showToast("Worker closed");
    }
    void pollOnce(true);
  } catch (err) {
    showToast(`Close failed: ${err.message}`);
  }
}
