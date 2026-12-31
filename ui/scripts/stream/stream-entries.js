// Start and end times of every tool call, taken from all of its events.
function collectToolTiming(events) {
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
  return toolTiming;
}

function streamEntryKey(draft, kind, seq) {
  return `${draft.worker.worker_id}:${kind}:${seq}`;
}

function flushThought(draft) {
  if (!draft.thoughtBuf) return;
  if (!draft.workGroup) startWorkGroup(draft, 0);
  const details = document.createElement("details");
  details.className = "thought";
  const thoughtKey = streamEntryKey(draft, "h", draft.thoughtSeq);
  details.setAttribute("data-key", thoughtKey);
  details.innerHTML = `<summary>${CHEVRON_SVG}<span>Thought</span></summary><div class="thought-body">${escapeHtml(draft.thoughtBuf)}</div>`;
  draft.workGroup.body.appendChild(details);
  draft.thoughtBuf = "";
}

function startWorkGroup(draft, seq, ts) {
  if (draft.workGroup) return draft.workGroup;
  const body = document.createElement("div");
  body.className = "work-group-body";
  draft.workGroup = {
    key: streamEntryKey(draft, "g", seq),
    startMs: parseTs(ts),
    endMs: parseTs(ts),
    body,
  };
  return draft.workGroup;
}

function touchWorkGroup(draft, ev) {
  const grp = startWorkGroup(draft, ev.seq, ev.ts);
  const ms = parseTs(ev.ts);
  if (ms > 0 && (grp.startMs === 0 || ms < grp.startMs)) grp.startMs = ms;
  if (ms > 0 && ms > grp.endMs) grp.endMs = ms;
  return grp;
}

function pickToolTitle(existingTitle, ev) {
  const incoming = typeof ev.title === "string" ? ev.title : "";
  if (incoming && (!ev.tool_call_id || incoming !== ev.tool_call_id || !existingTitle)) {
    return incoming;
  }
  return existingTitle || incoming || ev.tool_call_id || "tool";
}

function renderToolDetails(draft, entry) {
  const timing = entry.toolCallId ? draft.toolTiming.get(entry.toolCallId) : null;
  const toolActive = Boolean(timing && !timing.done && draft.isActiveWorker && timing.startMs > 0);
  const toolLive = toolActive && !draft.isStale;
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
      ? `<span class="tool-timer${toolActive && draft.isStale ? " stale" : ""}"${toolLive ? ` data-live-start="${timing.startMs}" data-live-compact="1"` : ""}>${formatDuration(toolMs, true)}</span>`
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
}

function flushWorkGroup(draft, isFinalGroup) {
  flushThought(draft);
  if (!draft.workGroup) return;
  const grp = draft.workGroup;
  draft.workGroup = null;
  const details = document.createElement("details");
  details.className = "work-group";
  details.setAttribute("data-key", grp.key);
  if (state.openGroups.has(grp.key)) details.open = true;
  details.addEventListener("toggle", () => {
    if (details.open) state.openGroups.add(grp.key);
    else state.openGroups.delete(grp.key);
  });

  const isGroupActive = isFinalGroup && draft.isActiveWorker && grp.startMs > 0;
  const isLive = isGroupActive && !draft.isStale;
  const endMs = isLive
    ? Date.now()
    : isGroupActive
      ? Math.max(grp.endMs, state.lastPollSuccessAt || 0)
      : grp.endMs;
  const elapsed = grp.startMs > 0 ? Math.max(0, endMs - grp.startMs) : 0;
  const prefix = isGroupActive ? "Working for " : "Worked for ";
  const suffix = isGroupActive && draft.isStale ? " (stale)" : "";
  const timerAttrs = isLive
    ? ` data-live-start="${grp.startMs}" data-live-prefix="${prefix}"`
    : "";
  const timerClass = isGroupActive && draft.isStale ? "live-timer stale" : "live-timer";

  const summary = document.createElement("summary");
  summary.innerHTML = `<span class="${timerClass}"${timerAttrs}>${prefix}${formatDuration(elapsed)}${suffix}</span>${CHEVRON_SVG}`;
  details.appendChild(summary);
  details.appendChild(grp.body);
  draft.frag.appendChild(details);
}

function flushAssistant(draft) {
  if (!draft.assistantBuf) return;
  flushWorkGroup(draft, false);
  const div = document.createElement("div");
  div.className = "msg-assistant md";
  div.setAttribute("data-key", streamEntryKey(draft, "a", draft.assistantSeq));
  div.innerHTML = renderMarkdown(draft.assistantBuf, draft.worker.cwd);
  draft.frag.appendChild(div);
  appendMessageFooter(draft, {
    sender: "assistant",
    key: streamEntryKey(draft, "af", draft.assistantSeq),
    text: draft.assistantBuf,
    ts: draft.assistantTs,
  });
  draft.assistantBuf = "";
}

function appendMessageFooter(draft, message) {
  const footer = createMessageFooter(message);
  if (message.sender === "assistant") draft.latestResponseFooter = footer;
  draft.frag.appendChild(footer);
}

function appendAssistantChunk(draft, ev) {
  flushThought(draft);
  flushWorkGroup(draft, false);
  if (!draft.assistantBuf) {
    draft.assistantSeq = ev.seq;
    draft.assistantTs = "";
  }
  // The age of a response counts from its latest text.
  if (parseTs(ev.ts)) draft.assistantTs = ev.ts;
  draft.assistantBuf += ev.text || "";
}

function appendThoughtChunk(draft, ev) {
  flushAssistant(draft);
  touchWorkGroup(draft, ev);
  if (!draft.thoughtBuf) draft.thoughtSeq = ev.seq;
  draft.thoughtBuf += ev.text || "";
}

function updateToolRow(draft, row, ev) {
  if (row.group === draft.workGroup) touchWorkGroup(draft, ev);
  row.title = pickToolTitle(row.title, ev);
  if (ev.status) row.status = ev.status;
  if (ev.raw_input !== undefined) row.rawInput = ev.raw_input;
  if (ev.raw_output !== undefined) row.rawOutput = ev.raw_output;
  renderToolDetails(draft, row);
}

function appendPromptRow(draft, ev) {
  flushWorkGroup(draft, false);
  const promptKey = streamEntryKey(draft, "p", ev.seq);
  const card = createPromptCard(promptKey, ev.text || "");
  card.setAttribute("data-key", promptKey);
  draft.frag.appendChild(card);
  appendMessageFooter(draft, {
    sender: "user",
    key: streamEntryKey(draft, "pf", ev.seq),
    text: ev.text || "",
    ts: ev.ts,
  });
}

function appendSteerRow(draft, ev) {
  flushWorkGroup(draft, false);
  const div = document.createElement("div");
  const applied = ev.status === "applied";
  div.className = "steer-divider" + (applied ? " applied" : "");
  div.setAttribute("data-key", streamEntryKey(draft, "s", ev.seq));
  div.innerHTML = `<span class="steer-tag">${applied ? "applied" : "pending"}</span><span class="steer-text">${escapeHtml(ev.text || "")}</span>`;
  draft.frag.appendChild(div);
}

function appendToolRow(draft, ev) {
  const group = touchWorkGroup(draft, ev);
  const details = document.createElement("details");
  details.className = "tool";
  const toolKey = streamEntryKey(draft, "t", ev.tool_call_id || ev.seq);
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
  renderToolDetails(draft, entry);
  if (ev.tool_call_id) draft.toolRows.set(ev.tool_call_id, entry);
  group.body.appendChild(details);
}

function appendDiffRow(draft, ev) {
  touchWorkGroup(draft, ev);
  const details = document.createElement("details");
  details.className = "tool";
  details.setAttribute("data-key", streamEntryKey(draft, "d", ev.seq));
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
  draft.workGroup.body.appendChild(details);
}

function formatAgentLabel(id) {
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
}

function appendPeerMessageRow(draft, ev) {
  flushWorkGroup(draft, false);
  const rawStatus = String(ev.status || "sent").toLowerCase();
  const statusClass =
    rawStatus === "received"
      ? "received"
      : rawStatus === "delivered"
        ? "delivered"
        : rawStatus === "queued" || rawStatus === "pending"
          ? "queued"
          : rawStatus === "blocked" || rawStatus === "dropped"
            ? "blocked"
            : rawStatus === "failed" || rawStatus === "error"
              ? "failed"
              : "sent";
  const div = document.createElement("div");
  div.className = `msg-card peer peer-${statusClass}`;
  div.setAttribute("data-key", streamEntryKey(draft, "m", ev.seq));
  div.innerHTML = `<div class="peer-header"><span class="peer-route">${escapeHtml(formatAgentLabel(ev.sender))} → ${escapeHtml(formatAgentLabel(ev.recipient))}</span><span class="peer-status">${escapeHtml(ev.status || "sent")}</span></div><div class="peer-body">${escapeHtml(ev.text || "")}</div>`;
  draft.frag.appendChild(div);
}

function appendErrorRow(draft, ev) {
  flushWorkGroup(draft, false);
  const div = document.createElement("div");
  div.className = "msg-card error";
  div.setAttribute("data-key", streamEntryKey(draft, "e", ev.seq));
  div.textContent = ev.text || "Error";
  draft.frag.appendChild(div);
}

// A request one of the worker's rules answered, kept among the steps it was part of.
function appendAutoApprovalRow(draft, ev) {
  const group = touchWorkGroup(draft, ev);
  const div = document.createElement("div");
  div.className = "auto-approval";
  div.setAttribute("data-key", streamEntryKey(draft, "a", ev.seq));
  div.textContent = `Auto-approved ${ev.title || ""}`;
  group.body.appendChild(div);
}

function appendStreamEvent(draft, ev) {
  if (ev.type === "assistant_chunk") {
    appendAssistantChunk(draft, ev);
    return;
  }
  if (ev.type === "thought_chunk") {
    appendThoughtChunk(draft, ev);
    return;
  }
  if (ev.type === "peer_message_updated") {
    if (ev.status === "received") {
      flushAssistant(draft);
      flushWorkGroup(draft, false);
    }
    return;
  }
  const isToolEvent = ev.type === "tool_call" || ev.type === "tool_call_update";
  const toolRow = isToolEvent && ev.tool_call_id ? draft.toolRows.get(ev.tool_call_id) : null;
  // An update changes its row in place, so the text streaming before it goes on.
  if (toolRow) {
    updateToolRow(draft, toolRow, ev);
    return;
  }
  flushAssistant(draft);
  flushThought(draft);
  // Status and unknown events add no row, but still end the streaming text.
  if (isToolEvent) appendToolRow(draft, ev);
  else if (ev.type === "user_prompt") appendPromptRow(draft, ev);
  else if (ev.type === "user_steer") appendSteerRow(draft, ev);
  else if (ev.type === "diff") appendDiffRow(draft, ev);
  else if (ev.type === "peer_message") appendPeerMessageRow(draft, ev);
  else if (ev.type === "error") appendErrorRow(draft, ev);
  else if (ev.status === "auto_approved_by_rule") appendAutoApprovalRow(draft, ev);
}

function buildStreamEntries(worker, events, isStale) {
  const isActiveWorker =
    worker.status === "running" ||
    worker.status === "steering" ||
    worker.status === "needs_permission" ||
    worker.status === "starting";

  // Rows are added to the fragment in order; streaming text and the open work group
  // are held here until an event of another kind ends them.
  const draft = {
    worker,
    isActiveWorker,
    isStale,
    toolTiming: collectToolTiming(events),
    toolRows: new Map(),
    frag: document.createDocumentFragment(),
    workGroup: null,
    assistantBuf: "",
    assistantSeq: 0,
    assistantTs: "",
    latestResponseFooter: null,
    thoughtBuf: "",
    thoughtSeq: 0,
  };

  for (const ev of events) appendStreamEvent(draft, ev);

  flushAssistant(draft);
  flushWorkGroup(draft, true);
  // The one footer that shows without being pointed at.
  draft.latestResponseFooter?.classList.add("latest");
  return draft.frag;
}
