// Checking what was read from disk, which an older or newer build may have written.

import { agentProfile } from "../acp/agent-profile.ts";
import type { WorkerEvent } from "../types.ts";
import type { SavedInbox, SavedWorker } from "../workers/worker-store.ts";

type Fields = Record<string, unknown>;

function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasTypes(value: Fields, type: "string" | "number", keys: readonly string[]): boolean {
  return keys.every((key) => typeof value[key] === type);
}

function hasArrays(value: Fields, keys: readonly string[]): boolean {
  return keys.every((key) => Array.isArray(value[key]));
}

function validChoices(value: unknown): boolean {
  return (
    isObject(value) &&
    agentProfile().configOrder.every((key) => {
      const options = value[key];
      return (
        options === undefined ||
        (Array.isArray(options) &&
          options.every(
            (option) =>
              isObject(option) &&
              hasTypes(option, "string", ["value", "name"]) &&
              (option.group === undefined || typeof option.group === "string"),
          ))
      );
    })
  );
}

/** Throws unless `value` has every field a worker is restored from. */
export function checkedWorker(value: unknown): SavedWorker {
  const valid =
    isObject(value) &&
    (value.choices === undefined || validChoices(value.choices)) &&
    hasTypes(value, "string", [
      "workerId",
      "conversationId",
      "name",
      "cwd",
      "sessionId",
      "model",
      "thoughtLevel",
      "mode",
      "status",
      "currentTurnText",
      "createdAt",
      "updatedAt",
    ]) &&
    hasTypes(value, "number", ["depth", "inFlightPrompts", "nextSeq"]) &&
    hasArrays(value, [
      "ancestorIds",
      "pendingPermissions",
      "toolStates",
      "modifiedFiles",
      "assistantChunks",
      "peerQueue",
      "warnings",
    ]);
  if (!valid) throw new Error("not a saved worker");
  return value as unknown as SavedWorker;
}

export function checkedEvent(value: unknown): WorkerEvent {
  if (!isObject(value) || typeof value.seq !== "number" || typeof value.type !== "string") {
    throw new Error("not a saved event");
  }
  return value as unknown as WorkerEvent;
}

export function checkedConversationIds(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string")) {
    throw new Error("not a list of conversation ids");
  }
  return value;
}

export function checkedInbox(value: unknown): SavedInbox {
  if (!isObject(value) || !hasArrays(value, ["messages", "deliveredIds"])) {
    throw new Error("not a saved inbox");
  }
  return value as unknown as SavedInbox;
}
