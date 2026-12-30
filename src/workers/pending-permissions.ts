// The permission requests a worker waits on: opening, answering, denying and cancelling them.

import { pickPermissionOption } from "../acp/permission-options.ts";
import { truncateUtf8String } from "./event-limits.ts";
import { MAX_PERMISSION_TITLE_BYTES, WorkerError, type PermissionOption } from "../types.ts";
import type { WorkerActivity } from "./worker-activity.ts";
import type { PendingPermissionInternal, WorkerRecord } from "./worker-record.ts";

export type PermissionOutcome = Parameters<PendingPermissionInternal["resolve"]>[0];

export class PendingPermissions {
  private activity: WorkerActivity;

  constructor(activity: WorkerActivity) {
    this.activity = activity;
  }

  /** Records an ACP permission request; the promise settles when it is answered. */
  request(
    worker: WorkerRecord,
    requestId: string | number,
    params: Record<string, unknown>,
  ): Promise<PermissionOutcome> {
    const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
    const toolCallId = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : undefined;
    const title = truncateUtf8String(
      typeof toolCall.title === "string" ? toolCall.title : "Permission requested",
      MAX_PERMISSION_TITLE_BYTES,
      { jsonEncoded: true },
    );
    const options: PermissionOption[] = Array.isArray(params.options)
      ? (params.options as PermissionOption[])
      : [];

    const key = String(requestId);
    const ts = new Date().toISOString();

    return new Promise((resolve) => {
      worker.pendingPermissions.set(key, {
        requestId,
        toolCallId,
        title,
        options,
        ts,
        resolve,
      });
      this.activity.appendEvent(worker, {
        type: "permission_request",
        request_id: requestId,
        tool_call_id: toolCallId,
        title,
        options,
        status: "pending",
      });
      this.activity.recomputeStatus(worker);
    });
  }

  /**
   * Allows a request once without asking the user, recording it under `title`.
   * Returns undefined when the request offers no one-time approval.
   */
  approve(
    worker: WorkerRecord,
    requestId: string | number,
    params: Record<string, unknown>,
    title: string,
  ): PermissionOutcome | undefined {
    const options = Array.isArray(params.options) ? (params.options as PermissionOption[]) : [];
    const answer = pickPermissionOption(options, "allow");
    if (answer.outcome.outcome === "cancelled") return undefined;
    const toolCallId = (params.toolCall as { toolCallId?: unknown } | undefined)?.toolCallId;
    this.activity.appendEvent(worker, {
      type: "permission_resolved",
      request_id: requestId,
      ...(typeof toolCallId === "string" ? { tool_call_id: toolCallId } : {}),
      title,
      decision: "allow",
      status: "auto_approved",
    });
    return answer;
  }

  /** Answers one request and returns its id as the agent sent it. */
  resolve(worker: WorkerRecord, requestId: string | number, decision: string): string | number {
    const key = String(requestId);
    const perm = worker.pendingPermissions.get(key);
    if (!perm) {
      throw new WorkerError(
        "PERMISSION_NOT_FOUND",
        `Pending permission ${key} not found on worker ${worker.workerId}`,
        undefined,
        404,
      );
    }
    worker.pendingPermissions.delete(key);
    const outcome = pickPermissionOption(perm.options, decision);
    perm.resolve(outcome);
    this.activity.appendEvent(worker, {
      type: "permission_resolved",
      request_id: perm.requestId,
      decision,
      status: outcome.outcome.outcome === "cancelled" ? "cancelled" : decision,
    });
    return perm.requestId;
  }

  /** Denies every open request, records each, and returns their ids. */
  denyAll(worker: WorkerRecord): string[] {
    const deniedIds: string[] = [];
    for (const [key, perm] of Array.from(worker.pendingPermissions.entries())) {
      worker.pendingPermissions.delete(key);
      deniedIds.push(key);
      const outcome = pickPermissionOption(perm.options, "deny");
      perm.resolve(outcome);
      this.activity.appendEvent(worker, {
        type: "permission_resolved",
        request_id: perm.requestId,
        decision: "deny",
        status: outcome.outcome.outcome === "cancelled" ? "cancelled" : "denied",
      });
    }
    return deniedIds;
  }

  /** Cancels every open request and records each in the event log. */
  cancelAll(worker: WorkerRecord): void {
    for (const [key, perm] of Array.from(worker.pendingPermissions.entries())) {
      worker.pendingPermissions.delete(key);
      perm.resolve({ outcome: { outcome: "cancelled" } });
      this.activity.appendEvent(worker, {
        type: "permission_resolved",
        request_id: perm.requestId,
        decision: "cancelled",
        status: "cancelled",
      });
    }
  }

  /** Cancels every open request without an event, for a worker that is going away. */
  dropAll(worker: WorkerRecord): void {
    for (const [key, perm] of Array.from(worker.pendingPermissions.entries())) {
      worker.pendingPermissions.delete(key);
      perm.resolve({ outcome: { outcome: "cancelled" } });
    }
  }
}
