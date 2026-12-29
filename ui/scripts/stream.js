function updateLiveTimers() {
  const now = Date.now();
  if (!state.pollStale) {
    const nodes = els.stream.querySelectorAll("[data-live-start]");
    for (const node of nodes) {
      const startMs = Number(node.getAttribute("data-live-start"));
      if (!Number.isFinite(startMs) || startMs <= 0) continue;
      const prefix = node.getAttribute("data-live-prefix") || "";
      const compact = node.getAttribute("data-live-compact") === "1";
      node.textContent = `${prefix}${formatDuration(now - startMs, compact)}`;
    }
  }
  const relNodes = els.stream.querySelectorAll("[data-rel-ts]");
  for (const node of relNodes) {
    const iso = node.getAttribute("data-rel-ts");
    if (iso) node.textContent = formatRelativeTime(iso);
  }
  renderAboutDialog();
}

// Every render goes through here, so that nodes present in the previous one are kept.
function showInStream(node) {
  const content = document.createDocumentFragment();
  content.appendChild(node);
  patchChildren(els.stream, content);
}

function createEmptyMessage(key, html) {
  const message = document.createElement("div");
  message.className = "empty";
  message.setAttribute("data-key", key);
  message.innerHTML = html;
  return message;
}

// Writes only requests not announced before, so that a re-render or a tab switch stays silent.
function announcePermissions(worker) {
  const messages = [];
  for (const perm of state.pendingPermissions) {
    const key = `${worker.worker_id}:${perm.request_id}:${perm.tool_call_id}`;
    if (state.announcedPermissions.has(key)) continue;
    state.announcedPermissions.add(key);
    const display = parsePermissionDisplay(perm);
    const name = (worker.name || "").trim() || worker.worker_id;
    messages.push(`${name} needs permission. ${display.heading} ${display.detail}`);
  }
  if (messages.length > 0) els.announcer.textContent = messages.join(" ");
}

function renderStream(worker) {
  if (!worker) {
    if (isConversationPickerVisible(worker)) {
      const pickerKey =
        "__picker__:" +
        state.availableConversations
          .map(
            (c) =>
              `${c.conversation_id}:${c.worker_count}:${c.active_count}:${c.pending_permissions}:${(c.worker_names || []).join(",")}:${c.last_activity_at}:${formatRelativeTime(c.last_activity_at)}`,
          )
          .join("|");
      if (state.lastStreamKey === pickerKey) return;
      state.lastStreamKey = pickerKey;

      const wrap = document.createElement("div");
      wrap.className = "empty-picker";
      const header = document.createElement("div");
      header.className = "empty-picker-header";
      const topRow = document.createElement("div");
      topRow.className = "empty-picker-top";
      const title = document.createElement("div");
      title.className = "empty-picker-title";
      title.textContent = "Select a conversation";
      const backBtn = document.createElement("button");
      backBtn.type = "button";
      backBtn.className = "btn btn-ghost btn-sm empty-picker-back";
      backBtn.textContent = "Back";
      backBtn.onclick = () => {
        state.showConversationPicker = false;
        render();
      };
      topRow.appendChild(title);
      topRow.appendChild(backBtn);
      const desc = document.createElement("div");
      desc.className = "empty-picker-desc";
      desc.textContent =
        "No conversation scope provided by the host. Choose another session with workers to attach as a fallback.";
      header.appendChild(topRow);
      header.appendChild(desc);
      wrap.appendChild(header);
      const list = document.createElement("div");
      list.className = "conv-list";
      for (const conv of state.availableConversations) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "conv-item";
        btn.setAttribute("data-key", conv.conversation_id);
        const dotClass =
          conv.pending_permissions > 0
            ? "needs_permission"
            : conv.active_count > 0
              ? "running"
              : "idle";
        const names =
          Array.isArray(conv.worker_names) && conv.worker_names.length > 0
            ? conv.worker_names.join(", ")
            : formatShortConvId(conv.conversation_id);
        const countLabel = `${conv.worker_count} ${conv.worker_count === 1 ? "worker" : "workers"}`;
        const activeLabel = conv.active_count > 0 ? `${conv.active_count} active` : "idle";
        const relTime = formatRelativeTime(conv.last_activity_at);
        const permBadge =
          conv.pending_permissions > 0
            ? `<span class="conv-item-perm">${conv.pending_permissions} permission${conv.pending_permissions === 1 ? "" : "s"}</span>`
            : "";
        btn.innerHTML = `
          <span class="conv-item-main">
            <span class="conv-item-top">
              <span class="dot ${dotClass}"></span>
              <span class="conv-item-names">${escapeHtml(names)}</span>
              ${relTime ? `<span class="conv-item-time" data-rel-ts="${escapeHtml(conv.last_activity_at)}">${escapeHtml(relTime)}</span>` : ""}
            </span>
            <span class="conv-item-meta">
              <span class="conv-item-id">${escapeHtml(formatShortConvId(conv.conversation_id))}</span>
              <span>${escapeHtml(countLabel)}</span>
              <span>${escapeHtml(activeLabel)}</span>
              ${permBadge}
            </span>
          </span>
          <span class="conv-item-chevron">${CHEVRON_SVG}</span>
        `;
        btn.onclick = () => {
          if (setConversationScope(conv.conversation_id, "manual")) {
            render();
            if (connected) void pollOnce(true);
          }
        };
        list.appendChild(btn);
      }
      wrap.appendChild(list);
      showInStream(wrap);
      return;
    }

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
    return;
  }

  const events = getActiveEvents();
  const lastEv = events.length > 0 ? events[events.length - 1] : null;
  const appliedCount = events.reduce((acc, e) => acc + (e.status === "applied" ? 1 : 0), 0);
  const permKey = state.pendingPermissions.map((p) => p.request_id).join(",");
  const isActiveWorker =
    worker.status === "running" ||
    worker.status === "steering" ||
    worker.status === "needs_permission" ||
    worker.status === "starting";
  const isStale = Boolean(state.pollStale);
  const workersKey = state.workers.map((w) => `${w.worker_id}:${w.name || ""}`).join(",");
  const streamKey = `${worker.worker_id}|${worker.status}|${isStale ? "stale" : "live"}|${events.length}|${lastEv ? lastEv.seq : 0}|${appliedCount}|${permKey}|${workersKey}`;
  if (streamKey === state.lastStreamKey) {
    return;
  }
  state.lastStreamKey = streamKey;

  // Build per-tool-call start/end timestamps from event stream
  const toolTiming = new Map();
  for (const ev of events) {
    if ((ev.type === "tool_call" || ev.type === "tool_call_update") && ev.tool_call_id) {
      const ms = parseTs(ev.ts);
      const rec = toolTiming.get(ev.tool_call_id) || { startMs: ms, endMs: ms, done: false };
      if (ms > 0 && (rec.startMs === 0 || ms < rec.startMs)) rec.startMs = ms;
      if (ms > 0 && ms > rec.endMs) rec.endMs = ms;
      const st = String(ev.status || "").toLowerCase();
      if (st === "completed" || st === "failed" || st === "cancelled" || st === "error") {
        rec.done = true;
      }
      toolTiming.set(ev.tool_call_id, rec);
    }
  }

  const stickToBottom =
    els.stream.scrollHeight - els.stream.scrollTop - els.stream.clientHeight < 60;
  const frag = document.createDocumentFragment();
  let assistantBuf = "";
  let thoughtBuf = "";
  let thoughtSeq = 0;
  let assistantSeq = 0;
  let workGroup = null;
  const entryKey = (kind, seq) => `${worker.worker_id}:${kind}:${seq}`;

  const flushThought = () => {
    if (!thoughtBuf) return;
    if (!workGroup) startWorkGroup(0);
    const details = document.createElement("details");
    details.className = "thought";
    const thoughtKey = entryKey("h", thoughtSeq);
    details.setAttribute("data-key", thoughtKey);
    details.innerHTML = `<summary>${CHEVRON_SVG}<span>Thought</span></summary><div class="thought-body">${escapeHtml(thoughtBuf)}</div>`;
    workGroup.body.appendChild(details);
    thoughtBuf = "";
  };

  const startWorkGroup = (seq, ts) => {
    if (workGroup) return workGroup;
    const body = document.createElement("div");
    body.className = "work-group-body";
    workGroup = {
      key: entryKey("g", seq),
      startMs: parseTs(ts),
      endMs: parseTs(ts),
      body,
    };
    return workGroup;
  };

  const touchWorkGroup = (ev) => {
    const grp = startWorkGroup(ev.seq, ev.ts);
    const ms = parseTs(ev.ts);
    if (ms > 0 && (grp.startMs === 0 || ms < grp.startMs)) grp.startMs = ms;
    if (ms > 0 && ms > grp.endMs) grp.endMs = ms;
    return grp;
  };

  const toolRows = new Map();
  const pickToolTitle = (existingTitle, ev) => {
    const incoming = typeof ev.title === "string" ? ev.title : "";
    if (incoming && (!ev.tool_call_id || incoming !== ev.tool_call_id || !existingTitle)) {
      return incoming;
    }
    return existingTitle || incoming || ev.tool_call_id || "tool";
  };

  const renderToolDetails = (entry) => {
    const timing = entry.toolCallId ? toolTiming.get(entry.toolCallId) : null;
    const toolActive = Boolean(timing && !timing.done && isActiveWorker && timing.startMs > 0);
    const toolLive = toolActive && !isStale;
    const toolEndMs =
      timing && timing.startMs > 0
        ? toolLive
          ? Date.now()
          : toolActive
            ? Math.max(timing.endMs, state.lastPollSuccessAt || 0)
            : timing.endMs
        : 0;
    const toolMs = timing && timing.startMs > 0 ? Math.max(0, toolEndMs - timing.startMs) : 0;
    const timerHtml =
      timing && timing.startMs > 0
        ? `<span class="tool-timer${toolActive && isStale ? " stale" : ""}"${toolLive ? ` data-live-start="${timing.startMs}" data-live-compact="1"` : ""}>${formatDuration(toolMs, true)}</span>`
        : "";

    const bodyData = entry.rawOutput ?? entry.rawInput;
    const bodyText = bodyData !== undefined ? JSON.stringify(bodyData, null, 2) : "";
    entry.details.innerHTML = `
        <summary>
          <span class="tool-left">${CHEVRON_SVG}<span class="tool-title">${escapeHtml(entry.title)}</span></span>
          <span class="tool-meta">${timerHtml}<span class="tool-status">${escapeHtml(entry.status)}</span></span>
        </summary>
        ${bodyText ? `<div class="tool-body">${escapeHtml(bodyText)}</div>` : ""}
      `;
  };

  const flushWorkGroup = (isFinalGroup) => {
    flushThought();
    if (!workGroup) return;
    const grp = workGroup;
    workGroup = null;
    const details = document.createElement("details");
    details.className = "work-group";
    details.setAttribute("data-key", grp.key);
    if (state.openGroups.has(grp.key)) details.open = true;
    details.addEventListener("toggle", () => {
      if (details.open) state.openGroups.add(grp.key);
      else state.openGroups.delete(grp.key);
    });

    const isGroupActive = isFinalGroup && isActiveWorker && grp.startMs > 0;
    const isLive = isGroupActive && !isStale;
    const endMs = isLive
      ? Date.now()
      : isGroupActive
        ? Math.max(grp.endMs, state.lastPollSuccessAt || 0)
        : grp.endMs;
    const elapsed = grp.startMs > 0 ? Math.max(0, endMs - grp.startMs) : 0;
    const prefix = isGroupActive ? "Working for " : "Worked for ";
    const suffix = isGroupActive && isStale ? " (stale)" : "";
    const timerAttrs = isLive
      ? ` data-live-start="${grp.startMs}" data-live-prefix="${prefix}"`
      : "";
    const timerClass = isGroupActive && isStale ? "live-timer stale" : "live-timer";

    const summary = document.createElement("summary");
    summary.innerHTML = `<span class="${timerClass}"${timerAttrs}>${prefix}${formatDuration(elapsed)}${suffix}</span>${CHEVRON_SVG}`;
    details.appendChild(summary);
    details.appendChild(grp.body);
    frag.appendChild(details);
  };

  const flushAssistant = () => {
    if (!assistantBuf) return;
    flushWorkGroup(false);
    const div = document.createElement("div");
    div.className = "msg-assistant md";
    div.setAttribute("data-key", entryKey("a", assistantSeq));
    div.innerHTML = renderMarkdown(assistantBuf, worker.cwd);
    frag.appendChild(div);
    assistantBuf = "";
  };

  for (const ev of events) {
    if (ev.type === "assistant_chunk") {
      flushThought();
      flushWorkGroup(false);
      if (!assistantBuf) assistantSeq = ev.seq;
      assistantBuf += ev.text || "";
      continue;
    }
    if (ev.type === "thought_chunk") {
      flushAssistant();
      touchWorkGroup(ev);
      if (!thoughtBuf) thoughtSeq = ev.seq;
      thoughtBuf += ev.text || "";
      continue;
    }
    if (ev.type === "tool_call" || ev.type === "tool_call_update") {
      const existing = ev.tool_call_id ? toolRows.get(ev.tool_call_id) : null;
      if (existing) {
        if (existing.group === workGroup) touchWorkGroup(ev);
        existing.title = pickToolTitle(existing.title, ev);
        if (ev.status) existing.status = ev.status;
        if (ev.raw_input !== undefined) existing.rawInput = ev.raw_input;
        if (ev.raw_output !== undefined) existing.rawOutput = ev.raw_output;
        renderToolDetails(existing);
        continue;
      }
    }
    flushAssistant();
    flushThought();

    if (ev.type === "user_prompt") {
      flushWorkGroup(false);
      const promptKey = entryKey("p", ev.seq);
      const card = createPromptCard(promptKey, ev.text || "");
      card.setAttribute("data-key", promptKey);
      frag.appendChild(card);
    } else if (ev.type === "user_steer") {
      flushWorkGroup(false);
      const div = document.createElement("div");
      const applied = ev.status === "applied";
      div.className = "steer-divider" + (applied ? " applied" : "");
      div.setAttribute("data-key", entryKey("s", ev.seq));
      div.innerHTML = `<span class="steer-tag">${applied ? "applied" : "pending"}</span><span class="steer-text">${escapeHtml(ev.text || "")}</span>`;
      frag.appendChild(div);
    } else if (ev.type === "tool_call" || ev.type === "tool_call_update") {
      const group = touchWorkGroup(ev);
      const details = document.createElement("details");
      details.className = "tool";
      const toolKey = entryKey("t", ev.tool_call_id || ev.seq);
      details.setAttribute("data-key", toolKey);
      if (state.openTools.has(toolKey)) details.open = true;
      details.addEventListener("toggle", () => {
        if (details.open) state.openTools.add(toolKey);
        else state.openTools.delete(toolKey);
      });
      const entry = {
        toolCallId: ev.tool_call_id || "",
        title: pickToolTitle("", ev),
        status: ev.status || "",
        rawInput: ev.raw_input,
        rawOutput: ev.raw_output,
        details,
        group,
      };
      renderToolDetails(entry);
      if (ev.tool_call_id) toolRows.set(ev.tool_call_id, entry);
      group.body.appendChild(details);
    } else if (ev.type === "diff") {
      touchWorkGroup(ev);
      const details = document.createElement("details");
      details.className = "tool";
      details.setAttribute("data-key", entryKey("d", ev.seq));
      details.open = true;
      const delLines = (ev.old_text || "")
        .split("\n")
        .filter(Boolean)
        .map((l) => `<span class="diff-del">- ${escapeHtml(l)}</span>`)
        .join("");
      const addLines = (ev.new_text || "")
        .split("\n")
        .filter(Boolean)
        .map((l) => `<span class="diff-add">+ ${escapeHtml(l)}</span>`)
        .join("");
      details.innerHTML = `
        <summary><span class="tool-left">${CHEVRON_SVG}<span class="tool-title">${escapeHtml(ev.path || "diff")}</span></span><span class="tool-status">diff</span></summary>
        <div class="tool-body">${delLines}${addLines}</div>
      `;
      workGroup.body.appendChild(details);
    } else if (ev.type === "peer_message") {
      flushWorkGroup(false);
      const formatAgentLabel = (id) => {
        if (!id) return "?";
        if (id === "main") return "main";
        const match = state.workers.find((w) => w.worker_id === id);
        if (!match) return id;
        const name = (match.name || "").trim() || match.worker_id;
        if (name === match.worker_id) return name;
        const dupCount = state.workers.filter(
          (w) => ((w.name || "").trim() || w.worker_id) === name,
        ).length;
        return dupCount > 1 ? `${name} (${match.worker_id})` : name;
      };
      const rawStatus = String(ev.status || "sent").toLowerCase();
      const statusClass =
        rawStatus === "delivered"
          ? "delivered"
          : rawStatus === "queued" || rawStatus === "pending"
            ? "queued"
            : rawStatus === "failed" || rawStatus === "error"
              ? "failed"
              : "sent";
      const div = document.createElement("div");
      div.className = `msg-card peer peer-${statusClass}`;
      div.setAttribute("data-key", entryKey("m", ev.seq));
      div.innerHTML = `<div class="peer-header"><span class="peer-route">${escapeHtml(formatAgentLabel(ev.sender))} → ${escapeHtml(formatAgentLabel(ev.recipient))}</span><span class="peer-status">${escapeHtml(ev.status || "sent")}</span></div><div class="peer-body">${escapeHtml(ev.text || "")}</div>`;
      frag.appendChild(div);
    } else if (ev.type === "error") {
      flushWorkGroup(false);
      const div = document.createElement("div");
      div.className = "msg-card error";
      div.setAttribute("data-key", entryKey("e", ev.seq));
      div.textContent = ev.text || "Error";
      frag.appendChild(div);
    } else if (ev.type === "status") {
      continue;
    }
  }

  flushAssistant();
  flushWorkGroup(true);

  // Prune stale selections for resolved permissions and closed/removed workers
  const openWorkerIds = new Set(getOpenWorkers().map((w) => w.worker_id));
  const permSelectionKey = (requestId) => `${worker.worker_id}:${requestId}`;
  const livePermIds = new Set(state.pendingPermissions.map((p) => permSelectionKey(p.request_id)));
  const workerPrefix = `${worker.worker_id}:`;
  for (const key of Array.from(state.permissionSelections.keys())) {
    const colonIdx = key.indexOf(":");
    const ownerId = colonIdx >= 0 ? key.slice(0, colonIdx) : key;
    if (!openWorkerIds.has(ownerId) || (key.startsWith(workerPrefix) && !livePermIds.has(key))) {
      state.permissionSelections.delete(key);
    }
  }

  // Render live interactive permission cards at bottom of stream
  state.pendingPermissions.forEach((perm, permIdx) => {
    const display = parsePermissionDisplay(perm);
    const choices = buildPermissionChoices(perm, display);
    const reqKey = permSelectionKey(perm.request_id);
    const titleId = `perm-title-${permIdx}`;
    const detailId = `perm-detail-${permIdx}`;
    const card = document.createElement("article");
    card.className = "perm-card";
    // The listeners below close over the choices, so a change to them needs a new card.
    card.setAttribute("data-key", `${reqKey}|${choices.map((c) => c.key).join(",")}`);
    card.setAttribute("aria-labelledby", `${titleId} ${detailId}`);

    const actions = document.createElement("footer");
    actions.className = "perm-actions";

    const skipBtn = document.createElement("button");
    skipBtn.type = "button";
    skipBtn.className = "btn btn-ghost perm-skip-btn";
    skipBtn.textContent = "Skip";
    skipBtn.setAttribute("aria-describedby", detailId);
    skipBtn.onclick = () => resolvePermission(worker.worker_id, perm.request_id, "cancel");
    actions.appendChild(skipBtn);

    let bodyEl;
    if (choices.length > 0) {
      const savedKey = state.permissionSelections.get(reqKey);
      const savedIdx = choices.findIndex((c) => c.key === savedKey);
      const preferredDefault = (() => {
        const nonPerm = choices.findIndex((c) => !c.permanent);
        if (nonPerm >= 0) return nonPerm;
        const rejectAlways = choices.findIndex((c) => c.kind === "reject_always");
        if (rejectAlways >= 0) return rejectAlways;
        return 0;
      })();
      let selectedIdx = savedIdx >= 0 ? savedIdx : preferredDefault;
      state.permissionSelections.set(reqKey, choices[selectedIdx].key);

      const optionsGroup = document.createElement("div");
      optionsGroup.className = "perm-options";
      optionsGroup.setAttribute("role", "radiogroup");
      optionsGroup.setAttribute("aria-labelledby", titleId);
      optionsGroup.setAttribute("aria-describedby", detailId);

      const choiceBtns = [];
      const submitSelected = () => {
        const active = choices[selectedIdx];
        if (!active) return;
        resolvePermission(worker.worker_id, perm.request_id, active.decision);
      };
      const setSelected = (nextIdx, moveFocus = false) => {
        selectedIdx = (nextIdx + choices.length) % choices.length;
        state.permissionSelections.set(reqKey, choices[selectedIdx].key);
        choiceBtns.forEach((btn, i) => {
          const isSelected = i === selectedIdx;
          btn.setAttribute("aria-checked", isSelected ? "true" : "false");
          btn.setAttribute("tabindex", isSelected ? "0" : "-1");
        });
        if (moveFocus && choiceBtns[selectedIdx] && typeof choiceBtns[selectedIdx].focus === "function") {
          choiceBtns[selectedIdx].focus();
        }
      };

      choices.forEach((choice, idx) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "perm-choice";
        btn.setAttribute("role", "radio");
        btn.setAttribute("aria-describedby", detailId);
        btn.setAttribute("aria-checked", idx === selectedIdx ? "true" : "false");
        btn.setAttribute("tabindex", idx === selectedIdx ? "0" : "-1");
        btn.setAttribute("data-perm-decision", choice.decision);
        if (choice.permanent) {
          btn.setAttribute("data-perm-permanent", "true");
        }
        const emphasisHtml = choice.emphasis
          ? `<strong>${escapeHtml(choice.emphasis)}</strong>`
          : "";
        const hintHtml = choice.hint
          ? ` <span class="perm-choice-hint">${escapeHtml(choice.hint)}</span>`
          : "";
        btn.innerHTML = `<span class="perm-choice-num" aria-hidden="true">${idx + 1}</span><span class="perm-choice-text">${escapeHtml(choice.label)}${emphasisHtml}${hintHtml}</span>`;
        btn.onclick = () => setSelected(idx, false);
        btn.addEventListener("keydown", (ev) => {
          if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
          if (ev.key === "ArrowDown" || ev.key === "ArrowRight") {
            ev.preventDefault();
            setSelected(selectedIdx + 1, true);
          } else if (ev.key === "ArrowUp" || ev.key === "ArrowLeft") {
            ev.preventDefault();
            setSelected(selectedIdx - 1, true);
          } else if (ev.key === "Home") {
            ev.preventDefault();
            setSelected(0, true);
          } else if (ev.key === "End") {
            ev.preventDefault();
            setSelected(choices.length - 1, true);
          } else if (ev.key === "Enter") {
            ev.preventDefault();
            submitSelected();
          } else if (ev.key === " ") {
            ev.preventDefault();
            setSelected(idx, false);
          } else if (/^[1-9]$/.test(ev.key)) {
            const targetIdx = Number(ev.key) - 1;
            if (targetIdx < choices.length) {
              ev.preventDefault();
              setSelected(targetIdx, true);
            }
          }
        });
        choiceBtns.push(btn);
        optionsGroup.appendChild(btn);
      });

      const submitBtn = document.createElement("button");
      submitBtn.type = "button";
      submitBtn.className = "btn btn-allow perm-submit-btn";
      submitBtn.setAttribute("aria-describedby", detailId);
      submitBtn.innerHTML = `<span>Submit</span>${RETURN_SVG}`;
      submitBtn.onclick = () => submitSelected();
      actions.appendChild(submitBtn);

      bodyEl = optionsGroup;
    } else {
      state.permissionSelections.delete(reqKey);
      const emptyMsg = document.createElement("p");
      emptyMsg.className = "perm-empty";
      emptyMsg.textContent = "No options were offered for this request. Skip to cancel.";
      bodyEl = emptyMsg;
    }

    const iconSvg = display.kind === "command" ? TERMINAL_SVG : PERM_CARD_LOCK_SVG;
    card.innerHTML = `<header class="perm-header">${iconSvg}<h3 class="perm-title" id="${titleId}">${escapeHtml(display.heading)}</h3></header><pre class="perm-detail" id="${detailId}"><code>${escapeHtml(display.detail)}</code></pre>`;
    card.appendChild(bodyEl);
    card.appendChild(actions);
    frag.appendChild(card);
  });

  showInStream(frag);
  announcePermissions(worker);
  watchPromptCards(els.stream);
  if (stickToBottom) {
    els.stream.scrollTop = els.stream.scrollHeight;
  }
}
