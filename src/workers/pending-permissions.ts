// The permission requests a worker waits on: opening, answering, denying and cancelling them.

import { pickPermissionOption } from "../acp/permission-options.ts";
import { truncateUtf8String } from "./event-limits.ts";
import { MAX_PERMISSION_TITLE_BYTES, WorkerError, type PermissionOption } from "../types.ts";
import { offersWorkerRule, permissionTarget, ruleCovers, ruleFor } from "./permission-rules.ts";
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

    const target = offersWorkerRule(options) ? permissionTarget(params) : undefined;
    const key = String(requestId);
    const ts = new Date().toISOString();

    return new Promise((resolve) => {
      worker.pendingPermissions.set(key, {
        requestId,
        toolCallId,
        title,
        options,
        ...(target ? { workerRule: target } : {}),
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
    status: "auto_approved" | "auto_approved_by_rule" = "auto_approved",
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
      status,
    });
    return answer;
  }

  /** Allows a request that one of the worker's rules covers. */
  approveByRule(
    worker: WorkerRecord,
    requestId: string | number,
    params: Record<string, unknown>,
  ): PermissionOutcome | undefined {
    const target = permissionTarget(params);
    if (!target || !worker.permissionRules.some((rule) => ruleCovers(rule, target))) {
      return undefined;
    }
    const title = truncateUtf8String(
      target.kind === "command" ? target.command : `${target.server}/${target.tool}`,
      MAX_PERMISSION_TITLE_BYTES,
      { jsonEncoded: true },
    );
    return this.approve(worker, requestId, params, title, "auto_approved_by_rule");
  }

  /**
   * Allows one request and trusts the worker with what it asked for, or with every command
   * starting with `editedCommand`. A refusal leaves the request open.
   */
  allowForWorker(
    worker: WorkerRecord,
    requestId: string | number,
    editedCommand?: string,
  ): string | number {
    const perm = this.open(worker, requestId);
    const rule = perm.workerRule ? ruleFor(perm.workerRule, editedCommand) : undefined;
    if (!rule) {
      throw new WorkerError(
        "INVALID_INPUT",
        perm.workerRule
          ? "A shortened command must be leading whole words of the one asked for, without shell special characters"
          : "This request cannot be trusted for the worker",
        undefined,
        400,
      );
    }
    worker.permissionRules.push(rule);
    return this.answer(worker, perm, "allow", "allow_worker");
  }

  /** Answers one request and returns its id as the agent sent it. */
  resolve(worker: WorkerRecord, requestId: string | number, decision: string): string | number {
    return this.answer(worker, this.open(worker, requestId), decision, decision);
  }

  private open(worker: WorkerRecord, requestId: string | number): PendingPermissionInternal {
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
    return perm;
  }

  /** Sends the agent the option for `decision`, and records the answer as `recorded`. */
  private answer(
    worker: WorkerRecord,
    perm: PendingPermissionInternal,
    decision: string,
    recorded: string,
  ): string | number {
    worker.pendingPermissions.delete(String(perm.requestId));
    const outcome = pickPermissionOption(perm.options, decision);
    perm.resolve(outcome);
    this.activity.appendEvent(worker, {
      type: "permission_resolved",
      request_id: perm.requestId,
      decision: recorded,
      status: outcome.outcome.outcome === "cancelled" ? "cancelled" : recorded,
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
