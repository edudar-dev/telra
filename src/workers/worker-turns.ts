// The turns a worker runs: prompting, steering, interrupting and following up.

import crypto from "node:crypto";
import type { AcpClient } from "../acp/acp-client.ts";
import { agentProfile } from "../acp/agent-profile.ts";
import type { AcpPromptResult } from "../acp/acp-messages.ts";
import type { PendingPermissions } from "./pending-permissions.ts";
import { WorkerError, type FollowUpWorkerResult, type WorkerStatus } from "../types.ts";
import type { WorkerActivity } from "./worker-activity.ts";
import type { WorkerRecord } from "./worker-record.ts";
import { assertWorkerOpen, type WorkerRegistry } from "./worker-registry.ts";

export interface CompletedTurn {
  text: string;
  messagedRecipients: Set<string>;
  stopReason: string;
}

/** What the rest of the daemon hears about a worker's turns. */
export interface TurnReporter {
  /** The last prompt in flight returned; the waiters for it have already settled. */
  turnCompleted: (worker: WorkerRecord, turn: CompletedTurn) => void;
  /** The turn in flight was asked to stop; it may take a while to return. */
  turnCancelled: (worker: WorkerRecord) => void;
  /** The last prompt in flight failed while the ACP process was still running. */
  turnFailed: (worker: WorkerRecord) => void;
  promptSettled: (
    workerId: string,
    promptId: string,
    stopReason: string,
    inFlightPrompts: number,
  ) => void;
}

export interface WorkerTurnsDeps {
  acp: AcpClient;
  registry: WorkerRegistry;
  activity: WorkerActivity;
  permissions: PendingPermissions;
  report: TurnReporter;
  cancelSettleTimeoutMs?: number;
  /** Attaches a detached worker to its session before it is prompted. */
  resume: (worker: WorkerRecord) => Promise<void>;
}

export function resolveAllWaiters(worker: WorkerRecord): void {
  const waiters = worker.promptSettleWaiters.splice(0, worker.promptSettleWaiters.length);
  for (const fn of waiters) fn();
}

export class WorkerTurns {
  private deps: WorkerTurnsDeps;
  // A steer may outlive the prompt it was meant to join. Keep the actual prompt
  // result until the last steer settles, even if its answer has already arrived.
  private codexPrompts = new WeakMap<WorkerRecord, Promise<AcpPromptResult>>();

  constructor(deps: WorkerTurnsDeps) {
    this.deps = deps;
  }

  /** Sends `text` to the worker's session and follows the turn to its end. */
  dispatch(
    worker: WorkerRecord,
    text: string,
    promptId: string,
    options?: {
      isPeerDelivery?: boolean;
      autoMentionHopCount?: number;
      steer?: ReturnType<typeof agentProfile>["steer"];
    },
  ): void {
    const { acp, registry, activity, report } = this.deps;
    if (!registry.isActive(worker)) {
      return;
    }
    if (options?.isPeerDelivery) {
      if (typeof options.autoMentionHopCount === "number") {
        worker.autoMentionHopCount = options.autoMentionHopCount;
      }
    } else {
      worker.autoMentionHopCount = 0;
    }

    worker.inFlightPrompts += 1;
    worker.error = undefined;
    activity.recomputeStatus(worker);

    this.send(worker, text, options?.steer)
      .then((res) => {
        if (!registry.isActive(worker)) {
          worker.inFlightPrompts = 0;
          return;
        }
        const stopReason = typeof res?.stopReason === "string" ? res.stopReason : "end_turn";
        worker.inFlightPrompts = Math.max(0, worker.inFlightPrompts - 1);
        if (worker.inFlightPrompts === 0) {
          this.codexPrompts.delete(worker);
          resolveAllWaiters(worker);
          this.completeTurn(worker, stopReason);
        }
        activity.recomputeStatus(worker);
        report.promptSettled(worker.workerId, promptId, stopReason, worker.inFlightPrompts);
      })
      .catch((err: unknown) => {
        if (!registry.isActive(worker)) {
          worker.inFlightPrompts = 0;
          return;
        }
        worker.inFlightPrompts = Math.max(0, worker.inFlightPrompts - 1);
        const message = err instanceof Error ? err.message : String(err);
        activity.appendEvent(worker, {
          type: "error",
          prompt_id: promptId,
          text: message,
        });
        if (worker.inFlightPrompts === 0) {
          this.codexPrompts.delete(worker);
          worker.mcpCalls.clear();
          worker.messagedRecipientsThisTurn.clear();
          if (worker.currentTurnText.trim().length > 0) {
            worker.assistantChunks.push(worker.currentTurnText);
          }
          worker.currentTurnText = "";
          worker.error = message;
          resolveAllWaiters(worker);
          // Nothing restarts the agent unasked, which telling the parent would do.
          if (acp.pid !== null) report.turnFailed(worker);
        }
        activity.recomputeStatus(worker);
      });
  }

  private completeTurn(worker: WorkerRecord, stopReason: string) {
    worker.mcpCalls.clear();
    const text = worker.currentTurnText;
    const messagedRecipients = new Set(worker.messagedRecipientsThisTurn);
    worker.messagedRecipientsThisTurn.clear();
    if (text.trim()) worker.assistantChunks.push(text);
    worker.currentTurnText = "";
    this.deps.report.turnCompleted(worker, { text, messagedRecipients, stopReason });
  }

  /** Prompts at once when the session is attached, which steering's ordering relies on. */
  private send(
    worker: WorkerRecord,
    text: string,
    steer?: ReturnType<typeof agentProfile>["steer"],
  ): Promise<AcpPromptResult> {
    const { acp } = this.deps;
    const params = { sessionId: worker.sessionId, text };
    const cancellations = worker.cancellations;
    const canPrompt = () =>
      this.deps.registry.isActive(worker) && worker.cancellations === cancellations;
    const beginFallback = async () => {
      if (!canPrompt()) return { stopReason: "cancelled" };
      const previous = this.codexPrompts.get(worker);
      const next = Promise.resolve(previous).then((result) => {
        if (!canPrompt()) return { stopReason: "cancelled" };
        if (result) this.completeTurn(worker, result.stopReason ?? "end_turn");
        return acp.prompt(params);
      });
      this.codexPrompts.set(worker, next);
      return next;
    };
    const prompt = () => {
      if (steer) {
        const original = this.codexPrompts.get(worker);
        return steer(acp, params, beginFallback).then((result) => {
          if (result.outcome !== "injected") return result;
          // Acknowledging the injection says nothing about the turn's outcome.
          // A replacement prompt may have started after an interrupt timed out.
          const turn = canPrompt() ? this.codexPrompts.get(worker) : original;
          return turn ?? result;
        });
      }
      const turn = acp.prompt(params);
      if (agentProfile().defaultMode === "read-only") this.codexPrompts.set(worker, turn);
      return turn;
    };
    if (!worker.detached) return prompt();

    return this.deps
      .resume(worker)
      .then(() => (canPrompt() ? prompt() : { stopReason: "cancelled" }));
  }

  /** Records `prompt` as the user's and dispatches it, or `sentText` in its place. */
  prompt(worker: WorkerRecord, prompt: string, sentText = prompt): number {
    const promptId = `p-${crypto.randomUUID().slice(0, 8)}`;
    const event = this.deps.activity.appendEvent(worker, {
      type: "user_prompt",
      prompt_id: promptId,
      text: prompt,
    });
    this.dispatch(worker, sentText, promptId);
    return event.seq;
  }

  async steer(
    worker: WorkerRecord,
    prompt: string,
    denyPendingAndSteer: boolean,
  ): Promise<{
    worker_id: string;
    status: WorkerStatus;
    seq: number;
    in_flight_prompts: number;
    denied_permission_ids: string[];
  }> {
    const { activity, permissions } = this.deps;
    let deniedIds: string[] = [];
    if (worker.pendingPermissions.size > 0) {
      if (!denyPendingAndSteer) {
        const pendingIds = Array.from(worker.pendingPermissions.values()).map((p) => p.requestId);
        throw new WorkerError(
          "PERMISSION_PENDING",
          `Cannot steer while ${pendingIds.length} permission request(s) are open. Resolve them or pass deny_pending_and_steer: true.`,
          { pending_permission_ids: pendingIds },
          409,
        );
      }

      // Deny all open permissions first so the agent does not reject P2 with -32603.
      deniedIds = permissions.denyAll(worker);
      // Flush the microtask queue so permission JSON-RPC responses are written
      // to acp.stdin strictly before the subsequent session/prompt (P2).
      await new Promise<void>((resolve) => setImmediate(resolve));
      assertWorkerOpen(worker);
      activity.recomputeStatus(worker);
    }

    const promptId = `p-${crypto.randomUUID().slice(0, 8)}`;
    const steerEvent = activity.appendEvent(worker, {
      type: "user_steer",
      prompt_id: promptId,
      status: "pending",
      text: prompt,
    });
    worker.pendingSteerSeqs.push(steerEvent.seq);

    this.dispatch(worker, prompt, promptId, { steer: agentProfile().steer });

    return {
      worker_id: worker.workerId,
      status: worker.status,
      seq: steerEvent.seq,
      in_flight_prompts: worker.inFlightPrompts,
      denied_permission_ids: deniedIds,
    };
  }

  async interrupt(
    worker: WorkerRecord,
    prompt?: string,
  ): Promise<{ worker_id: string; status: WorkerStatus; cancelled: boolean; seq: number }> {
    const { acp, activity, permissions } = this.deps;
    // Cancel open permissions as well so cancellation settles cleanly.
    permissions.cancelAll(worker);

    let cancelled = false;
    if (worker.inFlightPrompts > 0) {
      cancelled = true;
      const settled = new Promise<void>((resolve) => {
        const timeoutMs = this.deps.cancelSettleTimeoutMs ?? 5_000;
        const timer = setTimeout(resolve, timeoutMs);
        worker.promptSettleWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      worker.cancellations = (worker.cancellations ?? 0) + 1;
      worker.mcpCalls.clear();
      acp.cancel(worker.sessionId);
      this.deps.report.turnCancelled(worker);
      await settled;
    }

    assertWorkerOpen(worker);

    let seq = worker.nextSeq - 1;
    if (typeof prompt === "string" && prompt.trim().length > 0) {
      seq = this.prompt(worker, prompt);
    } else {
      activity.recomputeStatus(worker);
    }

    return {
      worker_id: worker.workerId,
      status: worker.status,
      cancelled,
      seq,
    };
  }

  /** Interrupts, steers or prompts, depending on `interrupt` and on whether a turn runs. */
  async followUp(
    worker: WorkerRecord,
    prompt: string,
    interrupt: boolean,
  ): Promise<FollowUpWorkerResult> {
    if (interrupt) {
      const res = await this.interrupt(worker, prompt);
      return { worker_id: res.worker_id, status: res.status, mode: "interrupt", seq: res.seq };
    }
    if (worker.inFlightPrompts > 0) {
      const res = await this.steer(worker, prompt, false);
      return { worker_id: res.worker_id, status: res.status, mode: "steer", seq: res.seq };
    }
    const seq = this.prompt(worker, prompt);
    return { worker_id: worker.workerId, status: worker.status, mode: "prompt", seq };
  }
}
