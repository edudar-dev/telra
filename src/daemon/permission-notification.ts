// What the user is told when a worker is waiting for their approval.

import type { OsNotification } from "./os-notification.ts";

export interface PermissionNeeded {
  workerName: string;
  requestTitle: string;
}

/** Notification services cut long text themselves, at lengths that differ. */
const MAX_LINE_CHARACTERS = 200;

/** One short line, without the control characters an agent's text may carry. */
function singleLine(text: string): string {
  const characters = Array.from(
    text
      .replace(/\s+/g, " ")
      .replace(/\p{Cc}/gu, "")
      .trim(),
  );
  if (characters.length <= MAX_LINE_CHARACTERS) return characters.join("");
  return `${characters.slice(0, MAX_LINE_CHARACTERS - 1).join("")}…`;
}

export function permissionNotification(needed: PermissionNeeded): OsNotification {
  return {
    title: singleLine(`Telra: ${needed.workerName} needs permission`),
    body: singleLine(needed.requestTitle),
  };
}

/** `TELRA_NOTIFICATIONS=0` turns notifications off. */
export function notificationsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.TELRA_NOTIFICATIONS?.trim() !== "0";
}
