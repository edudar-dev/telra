function renderConversationPicker() {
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
}
