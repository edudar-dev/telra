const MAX_TREE_CUE_DEPTH = 3;

/**
 * Order open workers depth-first so children immediately follow their open parent.
 * Orphans (missing, closed, or self-referential parent) are promoted to top level,
 * and cycles are broken cleanly in input order so every worker appears once.
 */
export function orderOpenWorkers(workers = []) {
  const byId = new Map();
  for (const worker of workers) {
    if (worker?.worker_id) {
      byId.set(worker.worker_id, worker);
    }
  }

  const childrenByParent = new Map();
  const roots = [];
  for (const worker of workers) {
    const parentId = worker?.parent_worker_id;
    const hasOpenParent =
      typeof parentId === "string" &&
      parentId.length > 0 &&
      parentId !== worker.worker_id &&
      byId.has(parentId);
    if (hasOpenParent) {
      const list = childrenByParent.get(parentId);
      if (list) {
        list.push(worker);
      } else {
        childrenByParent.set(parentId, [worker]);
      }
    } else {
      roots.push(worker);
    }
  }

  const ordered = [];
  const visited = new Set();
  const visit = (worker, depth, parentName) => {
    const id = worker?.worker_id;
    if (id) {
      if (visited.has(id)) return;
      visited.add(id);
    }
    ordered.push({ worker, depth, parentName });
    if (!id) return;
    const children = childrenByParent.get(id);
    if (!children) return;
    const nextParentName = worker.name || id;
    for (const child of children) {
      visit(child, depth + 1, nextParentName);
    }
  };

  for (const root of roots) {
    visit(root, 0, null);
  }
  // Remaining unvisited workers belong to cycles or descend from one; break in input order.
  for (const worker of workers) {
    if (worker?.worker_id && !visited.has(worker.worker_id)) {
      visit(worker, 0, null);
    }
  }
  return ordered;
}

function renderSwitcher() {
  const tabs = document.createDocumentFragment();
  const showSwitch = Boolean(
    state.conversationId && (state.scopeSource === "auto" || state.scopeSource === "manual"),
  );
  els.switchConvBtn.style.display = showSwitch ? "inline-flex" : "none";
  for (const { worker: w, depth, parentName } of orderOpenWorkers(getOpenWorkers())) {
    // Patching keeps the live buttons and their first handlers, so those may only capture the ID.
    const workerId = w.worker_id;
    const workerName = w.name || workerId;
    const isClosing = state.closingWorkerIds.has(workerId);
    const tab = document.createElement("div");
    tab.className =
      "pill" + (workerId === state.activeWorkerId ? " active" : "") + (isClosing ? " closing" : "");
    tab.dataset.key = workerId;
    tab.dataset.workerId = workerId;
    if (depth > 0) {
      tab.dataset.depth = String(depth);
    }

    const selectBtn = document.createElement("button");
    selectBtn.type = "button";
    selectBtn.className = "pill-select";
    const isStale = Boolean(state.pollStale);
    const statusDetail =
      w.last_seq !== undefined && w.last_seq !== null
        ? `${w.status} · seq ${w.last_seq}`
        : w.status;
    const relationDetail = depth > 0 && parentName ? `child of ${parentName} · ` : "";
    const tabLabel = isStale
      ? `${workerName} · ${relationDetail}${statusDetail} (stale)`
      : `${workerName} · ${relationDetail}${statusDetail}`;
    selectBtn.title = tabLabel;
    selectBtn.setAttribute("aria-label", tabLabel);
    if (w.worker_id === state.activeWorkerId) {
      selectBtn.setAttribute("aria-current", "true");
    }
    const badge = [w.model ? w.model.split("/").pop() : "", w.thought_level || ""]
      .filter(Boolean)
      .join("·");
    const cueHtml =
      depth > 0
        ? `<span class="pill-tree-cue" aria-hidden="true">${"↳".repeat(Math.min(depth, MAX_TREE_CUE_DEPTH))}</span>`
        : "";
    selectBtn.innerHTML = `
      ${cueHtml}<span class="dot ${escapeHtml(w.status)}${isStale ? " stale" : ""}"></span>
      <span>${escapeHtml(workerName)}</span>
      ${badge ? `<span class="pill-badge">${escapeHtml(badge)}</span>` : ""}
    `;
    selectBtn.onclick = () => {
      // Requests belong to the worker being left; the next poll brings this one's.
      if (workerId !== state.activeWorkerId) state.pendingPermissions = [];
      state.activeWorkerId = workerId;
      state.lastConfigWorkerId = null;
      closeContextPopover();
      render();
      void pollOnce(true);
    };

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "pill-close";
    const closeLabel = isClosing ? `Closing ${workerName}` : `Close ${workerName}`;
    closeBtn.title = closeLabel;
    closeBtn.setAttribute("aria-label", closeLabel);
    // Not `disabled`, which would move keyboard focus off the button.
    if (isClosing) closeBtn.setAttribute("aria-disabled", "true");
    closeBtn.textContent = "×";
    closeBtn.onclick = (e) => {
      e.stopPropagation();
      void closeWorkerById(workerId);
    };

    tab.appendChild(selectBtn);
    tab.appendChild(closeBtn);
    tabs.appendChild(tab);
  }
  // Replacing the buttons would drop a click whose press and release straddle a render.
  patchChildren(els.switcher, tabs);
}

// The host already titles the pane, so an empty bar would only add a blank strip.
function renderTopbarVisibility() {
  const hasContent =
    els.switcher.children.length > 0 ||
    els.switchConvBtn.style.display !== "none" ||
    els.warningsBar.style.display !== "none";
  els.topbar.style.display = hasContent ? "" : "none";
}
