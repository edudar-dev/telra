import { readChoices } from "../acp/session-choices.ts";
import type { WorkerEvent } from "../types.ts";
import type { WorkerRecord } from "./worker-record.ts";

export interface SessionUpdateCallbacks {
  markPendingSteersApplied: (worker: WorkerRecord) => void;
  appendEvent: (worker: WorkerRecord, event: Omit<WorkerEvent, "seq" | "ts">) => WorkerEvent;
}

export function applySessionUpdate(
  worker: WorkerRecord,
  update: Record<string, unknown>,
  callbacks: SessionUpdateCallbacks,
): void {
  const updateType = String(update.sessionUpdate ?? update.type ?? "");

  if (updateType === "config_option_update") {
    Object.assign(worker, readChoices(update));
    return;
  }

  if (updateType === "usage_update") {
    const used = update.used;
    const size = update.size;
    if (
      typeof used === "number" &&
      Number.isFinite(used) &&
      used >= 0 &&
      typeof size === "number" &&
      Number.isFinite(size) &&
      size >= 1
    ) {
      worker.contextUsage = {
        used: Math.floor(used),
        size: Math.floor(size),
      };
      worker.updatedAt = new Date().toISOString();
    }
    return;
  }

  if (updateType === "agent_message_chunk") {
    callbacks.markPendingSteersApplied(worker);
    const content = update.content as { type?: string; text?: string } | undefined;
    const text = typeof content?.text === "string" ? content.text : String(update.text ?? "");
    if (text) {
      worker.currentTurnText += text;
      callbacks.appendEvent(worker, { type: "assistant_chunk", text });
    }
    return;
  }

  if (updateType === "agent_thought_chunk") {
    callbacks.markPendingSteersApplied(worker);
    const content = update.content as { type?: string; text?: string } | undefined;
    const text = typeof content?.text === "string" ? content.text : String(update.text ?? "");
    if (text) {
      callbacks.appendEvent(worker, { type: "thought_chunk", text });
    }
    return;
  }

  if (updateType === "tool_call" || updateType === "tool_call_update") {
    callbacks.markPendingSteersApplied(worker);
    const toolCallId = String(update.toolCallId ?? update.id ?? "");
    const previousTitle = toolCallId ? worker.toolStates.get(toolCallId)?.title : undefined;
    const rawTitle = update.title ?? update.name;
    const incomingTitle = rawTitle !== undefined && rawTitle !== null ? String(rawTitle) : "";
    const title =
      incomingTitle && (!toolCallId || incomingTitle !== toolCallId || !previousTitle)
        ? incomingTitle
        : previousTitle || incomingTitle || toolCallId;
    const status = String(update.status ?? "in_progress");
    const kind = typeof update.kind === "string" ? update.kind : undefined;
    if (toolCallId) {
      worker.toolStates.set(toolCallId, { title, status });
    }
    callbacks.appendEvent(worker, {
      type: updateType,
      tool_call_id: toolCallId,
      title,
      status,
      kind,
      raw_input: update.rawInput ?? update.input,
      raw_output: update.rawOutput ?? update.output,
    });

    const contents = Array.isArray(update.content) ? update.content : [];
    for (const item of contents) {
      if (item && typeof item === "object" && (item as Record<string, unknown>).type === "diff") {
        const d = item as Record<string, unknown>;
        const diffPath = typeof d.path === "string" ? d.path : "";
        if (diffPath) worker.modifiedFiles.add(diffPath);
        callbacks.appendEvent(worker, {
          type: "diff",
          tool_call_id: toolCallId,
          path: diffPath,
          old_text: typeof d.oldText === "string" ? d.oldText : undefined,
          new_text: typeof d.newText === "string" ? d.newText : undefined,
        });
      }
    }
  }
}
