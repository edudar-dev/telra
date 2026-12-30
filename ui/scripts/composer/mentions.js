export function parseLeadingMention(text, workers = []) {
  const trimmed = String(text || "").trimStart();
  const match = trimmed.match(/^@([^\s@]+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const rawTarget = match[1];
  const body = (match[2] || "").trim();
  if (rawTarget.toLowerCase() === "main") {
    return { kind: "main", target: "main", label: "main", body };
  }
  const active = workers.filter((w) => w.status !== "closed");
  const byId = active.find((w) => w.worker_id === rawTarget);
  if (byId) {
    return {
      kind: "worker",
      worker: byId,
      target: byId.worker_id,
      label: byId.name || byId.worker_id,
      body,
    };
  }
  const exact = active.filter((w) => w.name === rawTarget);
  if (exact.length === 1) {
    return {
      kind: "worker",
      worker: exact[0],
      target: exact[0].worker_id,
      label: exact[0].name || exact[0].worker_id,
      body,
    };
  }
  if (exact.length > 1) {
    return { kind: "ambiguous", target: rawTarget, candidates: exact, body };
  }
  const lower = rawTarget.toLowerCase();
  const ci = active.filter((w) => (w.name || "").toLowerCase() === lower);
  if (ci.length === 1) {
    return {
      kind: "worker",
      worker: ci[0],
      target: ci[0].worker_id,
      label: ci[0].name || ci[0].worker_id,
      body,
    };
  }
  if (ci.length > 1) {
    return { kind: "ambiguous", target: rawTarget, candidates: ci, body };
  }
  return null;
}

export function getMentionCandidates(query, workers = [], activeWorkerId = null) {
  const q = (query || "").toLowerCase();
  const nonClosed = workers.filter((w) => w.status !== "closed");
  const nameCounts = new Map();
  for (const w of nonClosed) {
    const key = (w.name || w.worker_id).toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) || 0) + 1);
  }
  const candidates = [
    { name: "main", id: "orchestrator", status: "idle", insertToken: "main" },
    ...nonClosed
      .filter((w) => w.worker_id !== activeWorkerId)
      .map((w) => {
        const name = w.name || w.worker_id;
        const isDup = (nameCounts.get(name.toLowerCase()) || 0) > 1;
        const hasSpace = /\s/.test(name);
        return {
          name,
          id: w.worker_id,
          status: w.status || "idle",
          insertToken: isDup || hasSpace ? w.worker_id : name,
        };
      }),
  ];
  if (!q) return candidates;
  return candidates.filter(
    (c) => c.name.toLowerCase().includes(q) || c.id.toLowerCase().includes(q),
  );
}
