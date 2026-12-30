function buildStreamEntries(worker, events, isStale) {
  const isActiveWorker =
    worker.status === "running" ||
    worker.status === "steering" ||
    worker.status === "needs_permission" ||
    worker.status === "starting";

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
  return frag;
}
