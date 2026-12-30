import type { WorkerEvent } from "../../src/types.ts";
import type {
  SavedInbox,
  SavedState,
  SavedWorker,
  WorkerStore,
} from "../../src/workers/worker-store.ts";

/** Copies on the way in and out, as storage on disk would. */
export class MemoryWorkerStore implements WorkerStore {
  readonly workers = new Map<string, SavedWorker>();
  readonly events = new Map<string, WorkerEvent[]>();
  inbox: SavedInbox = { messages: [], deliveredIds: [] };

  load(): SavedState {
    return structuredClone({
      workers: Array.from(this.workers.values(), (worker) => ({
        worker,
        events: this.events.get(worker.workerId) ?? [],
      })),
      inbox: this.inbox,
    });
  }

  appendEvents(workerId: string, events: readonly WorkerEvent[]): void {
    const saved = this.events.get(workerId) ?? [];
    this.events.set(workerId, [...saved, ...structuredClone(events)]);
  }

  saveWorker(worker: SavedWorker): void {
    this.workers.set(worker.workerId, structuredClone(worker));
  }

  removeWorker(workerId: string): void {
    this.workers.delete(workerId);
    this.events.delete(workerId);
  }

  saveInbox(inbox: SavedInbox): void {
    this.inbox = structuredClone(inbox);
  }
}
