// The tool call is part of the identity because an agent can reuse a request id.
function permissionKey(workerId, perm) {
  return `${workerId}:${perm.request_id}:${perm.tool_call_id}`;
}

// Call only with a request list the server returned for this worker: right after a tab switch the
// list is empty because it has not arrived yet, not because the requests were resolved.
function prunePermissionSelections(workerId, requests) {
  const openWorkerIds = new Set(getOpenWorkers().map((w) => w.worker_id));
  const liveKeys = new Set(requests.map((p) => permissionKey(workerId, p)));
  for (const key of Array.from(state.permissionSelections.keys())) {
    const ownerId = key.slice(0, key.indexOf(":"));
    if (!openWorkerIds.has(ownerId) || (ownerId === workerId && !liveKeys.has(key))) {
      state.permissionSelections.delete(key);
    }
  }
}

// Writes only requests not announced before, so that a re-render or a tab switch stays silent.
function announcePermissions(worker) {
  const messages = [];
  for (const perm of state.pendingPermissions) {
    const key = permissionKey(worker.worker_id, perm);
    if (state.announcedPermissions.has(key)) continue;
    state.announcedPermissions.add(key);
    const display = parsePermissionDisplay(perm);
    const name = (worker.name || "").trim() || worker.worker_id;
    messages.push(`${name} needs permission. ${display.heading} ${display.detail}`);
  }
  if (messages.length > 0) els.announcer.textContent = messages.join(" ");
}

function appendPermissionCards(frag, worker) {
  // Render live interactive permission cards at bottom of stream
  state.pendingPermissions.forEach((perm, permIdx) => {
    const display = parsePermissionDisplay(perm);
    const choices = buildPermissionChoices(perm, display);
    const reqKey = permissionKey(worker.worker_id, perm);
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
}
