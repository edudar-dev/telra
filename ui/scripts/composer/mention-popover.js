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
