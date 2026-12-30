// What a worker has done: its event log, its status, and the steer markers in the log.

import { truncateEventFields } from "./event-limits.ts";
import type { WorkerEvent, WorkerStatus } from "../types.ts";
import type { WorkerRecord } from "./worker-record.ts";

export interface ActivityListener {
  eventAppended: (workerId: string, event: WorkerEvent) => void;
  statusChanged: (worker: WorkerRecord, status: WorkerStatus) => void;
}

export class WorkerActivity {
  private listener: ActivityListener;

  constructor(listener: ActivityListener) {
    this.listener = listener;
  }

  appendEvent(worker: WorkerRecord, event: Omit<WorkerEvent, "seq" | "ts">): WorkerEvent {
    const truncated = truncateEventFields(event);
    const full: WorkerEvent = {
      seq: worker.nextSeq++,
      ts: new Date().toISOString(),
      ...truncated,
    };
    worker.events.push(full);
    worker.updatedAt = full.ts;
    this.listener.eventAppended(worker.workerId, full);
    return full;
  }

  setStatus(worker: WorkerRecord, status: WorkerStatus): void {
    const prev = worker.status;
    worker.status = status;
    worker.updatedAt = new Date().toISOString();
    if (prev !== status) {
      this.appendEvent(worker, {
        type: "status",
        worker_status: status,
        text: `${prev} -> ${status}`,
      });
      this.listener.statusChanged(worker, status);
    }
  }

  /** Sets the status that the worker's permissions, prompts and error add up to. */
  recomputeStatus(worker: WorkerRecord): void {
    if (worker.status === "closed") return;
    if (worker.pendingPermissions.size > 0) {
      this.setStatus(worker, "needs_permission");
      return;
    }
    if (worker.inFlightPrompts > 1) {
      this.setStatus(worker, "steering");
      return;
    }
    if (worker.inFlightPrompts === 1) {
      this.setStatus(worker, "running");
      return;
    }
    if (worker.error) {
      this.setStatus(worker, "error");
      return;
    }
    this.setStatus(worker, "idle");
  }

  markPendingSteersApplied(worker: WorkerRecord): void {
    if (worker.pendingSteerSeqs.length === 0) return;
    const seqs = worker.pendingSteerSeqs.splice(0, worker.pendingSteerSeqs.length);
    for (const targetSeq of seqs) {
      const target = worker.events.find((e) => e.seq === targetSeq);
      if (target && target.type === "user_steer" && target.status === "pending") {
        target.status = "applied";
      }
      this.appendEvent(worker, {
        type: "user_steer_applied",
        target_seq: targetSeq,
        status: "applied",
      });
    }
  }
}
