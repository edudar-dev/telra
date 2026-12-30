import type { WorkerEvent } from "../types.ts";
import type { ResolvedPeerRecipient, WorkerRecord } from "./worker-record.ts";

export function extractMentionTokens(text: string): string[] {
  if (!text) return [];
  const stripped = text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
  const seen = new Set<string>();
  const tokens: string[] = [];
  const regex = /(?:^|[\s([>])@([A-Za-z0-9][A-Za-z0-9_-]*)(?![A-Za-z0-9_/-])/g;
  for (const match of stripped.matchAll(regex)) {
    const token = match[1];
    if (!token) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(token);
  }
  return tokens;
}

export function formatPeerSender(
  workers: ReadonlyMap<string, WorkerRecord>,
  senderWorkerId: string,
): string {
  const sender = workers.get(senderWorkerId);
  if (!sender?.name || sender.name === sender.workerId) {
    return senderWorkerId;
  }
  return `${sender.name} (${sender.workerId})`;
}

export function resolvePeerRecipient(
  workers: ReadonlyMap<string, WorkerRecord>,
  rawRecipient: string,
  conversationId: string,
): ResolvedPeerRecipient {
  const cleaned = rawRecipient.trim().replace(/^@/, "").trim();
  if (!cleaned) {
    return { kind: "error", code: "recipient_not_found" };
  }
  if (cleaned.toLowerCase() === "main") {
    return { kind: "main" };
  }

  const byId = workers.get(cleaned);
  if (byId && byId.conversationId === conversationId) {
    if (byId.status === "closed") {
      return { kind: "error", code: "recipient_closed" };
    }
    return { kind: "worker", worker: byId };
  }

  const scoped = Array.from(workers.values()).filter((w) => w.conversationId === conversationId);
  const active = scoped.filter((w) => w.status !== "closed");

  const exactMatches = active.filter((w) => w.name === cleaned);
  if (exactMatches.length === 1 && exactMatches[0]) {
    return { kind: "worker", worker: exactMatches[0] };
  }
  if (exactMatches.length > 1) {
    return {
      kind: "error",
      code: "ambiguous_recipient",
      candidates: exactMatches.map((w) => ({ worker_id: w.workerId, name: w.name })),
    };
  }

  const lower = cleaned.toLowerCase();
  const ciMatches = active.filter((w) => w.name.toLowerCase() === lower);
  if (ciMatches.length === 1 && ciMatches[0]) {
    return { kind: "worker", worker: ciMatches[0] };
  }
  if (ciMatches.length > 1) {
    return {
      kind: "error",
      code: "ambiguous_recipient",
      candidates: ciMatches.map((w) => ({ worker_id: w.workerId, name: w.name })),
    };
  }

  const closedMatch = scoped.some((w) => w.status === "closed" && w.name.toLowerCase() === lower);
  if (closedMatch) {
    return { kind: "error", code: "recipient_closed" };
  }

  return { kind: "error", code: "recipient_not_found" };
}

export interface AutoMentionDispatchContext {
  workers: ReadonlyMap<string, WorkerRecord>;
  worker: WorkerRecord;
  turnText: string;
  messagedThisTurn: Set<string>;
  maxHops: number;
  appendEvent: (worker: WorkerRecord, event: Omit<WorkerEvent, "seq" | "ts">) => WorkerEvent;
  postMessage: (
    senderWorkerId: string,
    recipient: string,
    body: string,
    options: { isAutoMention: boolean; autoMentionHopCount: number },
  ) => Promise<unknown>;
}

export function dispatchAutoMentions(ctx: AutoMentionDispatchContext): void {
  const { workers, worker, turnText, messagedThisTurn, maxHops, appendEvent, postMessage } = ctx;
  if (worker.status === "closed") return;
  const tokens = extractMentionTokens(turnText);
  if (tokens.length === 0) return;

  const body = turnText.trim();
  if (!body) return;

  for (const token of tokens) {
    const resolved = resolvePeerRecipient(workers, token, worker.conversationId);
    if (resolved.kind === "error") {
      if (resolved.code === "ambiguous_recipient") {
        const candidates = (resolved.candidates ?? []).map((c) => c.worker_id).join(", ");
        const warn = `Auto-mention "@${token}" is ambiguous (${candidates}); skipped handoff.`;
        worker.warnings.push(warn);
        appendEvent(worker, { type: "warning", text: warn });
      }
      continue;
    }

    if (resolved.kind === "worker" && resolved.worker.workerId === worker.workerId) {
      continue;
    }

    const canonicalId = resolved.kind === "main" ? "main" : resolved.worker.workerId;
    if (messagedThisTurn.has(canonicalId)) {
      continue;
    }

    if (worker.autoMentionHopCount >= maxHops) {
      const targetLabel = resolved.kind === "main" ? "main" : resolved.worker.name;
      const warn = `Auto-mention hop limit (${maxHops}) reached; skipped handoff to @${targetLabel}.`;
      worker.warnings.push(warn);
      appendEvent(worker, { type: "warning", text: warn });
      break;
    }

    messagedThisTurn.add(canonicalId);
    void postMessage(worker.workerId, canonicalId, body, {
      isAutoMention: true,
      autoMentionHopCount: worker.autoMentionHopCount + 1,
    });
  }
}
