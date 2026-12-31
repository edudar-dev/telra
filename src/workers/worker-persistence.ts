// Keeping the store up to date with the open workers and the messages to `main`.

import type { MainInbox } from "./main-inbox.ts";
import { endInterruptedWork, type InterruptionDeps, workerFromSaved } from "./restored-worker.ts";
import { savedWorkerOf } from "./saved-worker.ts";
import type { WorkerRegistry } from "./worker-registry.ts";
import type { WorkerStore } from "./worker-store.ts";

/** Streaming output changes a worker many times a second; a crash loses at most this much. */
const DEFAULT_SAVE_DELAY_MS = 500;

export interface WorkerPersistenceDeps {
  store: WorkerStore;
  registry: WorkerRegistry;
  inbox: MainInbox;
  saveDelayMs?: number;
}

export class WorkerPersistence {
  private deps: WorkerPersistenceDeps;
  private changed = new Set<string>();
  private inboxChanged = false;
  /** The last event appended for each worker in the store. */
  private savedSeqs = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private restored = false;
  private lastSaveFailed = false;

  constructor(deps: WorkerPersistenceDeps) {
    this.deps = deps;
  }

  /** Brings back the saved workers and messages. Only the first call does anything. */
  restore(interruption: InterruptionDeps): void {
    if (this.restored) return;
    const { store, registry, inbox } = this.deps;
    const state = store.load();
    this.restored = true;
    inbox.restore(state.inbox.messages, state.inbox.deliveredIds);

    const oldestFirst = [...state.workers].sort((a, b) =>
      a.worker.createdAt.localeCompare(b.worker.createdAt),
    );
    const workers = oldestFirst.map(({ worker: saved, events }) => {
      const worker = workerFromSaved(saved, events);
      this.savedSeqs.set(worker.workerId, events.at(-1)?.seq ?? 0);
      registry.add(worker);
      return worker;
    });
    // Only once all are back, since ending one worker's work marks messages on others.
    for (const worker of workers) {
      endInterruptedWork(interruption, worker);
    }
  }

  workerChanged(workerId: string): void {
    this.changed.add(workerId);
    this.schedule();
  }

  mainInboxChanged(): void {
    this.inboxChanged = true;
    this.schedule();
  }

  /** Whether the last save left something that only this process still holds. */
  get failing(): boolean {
    return this.lastSaveFailed;
  }

  /** Saves what is pending and ignores later changes, which are those of shutting down. */
  stop(): void {
    this.save();
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.save();
    }, this.deps.saveDelayMs ?? DEFAULT_SAVE_DELAY_MS);
    this.timer.unref();
  }

  private save(): void {
    if (this.stopped) return;
    let failed = false;
    const attempt = (what: string, write: () => void, saved: () => void) => {
      try {
        write();
        saved();
      } catch (err) {
        failed = true;
        process.stderr.write(`Could not save ${what}: ${err}\n`);
      }
    };

    for (const workerId of this.changed) {
      attempt(
        `worker ${workerId}`,
        () => this.saveWorker(workerId),
        () => this.changed.delete(workerId),
      );
    }
    if (this.inboxChanged) {
      const { messages, waiterDeliveredIds } = this.deps.inbox;
      attempt(
        "messages to main",
        () =>
          this.deps.store.saveInbox({
            messages: [...messages],
            deliveredIds: [...waiterDeliveredIds],
          }),
        () => {
          this.inboxChanged = false;
        },
      );
    }
    this.lastSaveFailed = failed;
    if (failed) this.schedule();
  }

  private saveWorker(workerId: string): void {
    const { store, registry } = this.deps;
    const worker = registry.workers.get(workerId);
    if (!worker || worker.status === "closed") {
      store.removeWorker(workerId);
      this.savedSeqs.delete(workerId);
      return;
    }
    // A spawn that has not finished dies with the request for it.
    if (worker.status === "starting") return;

    const savedSeq = this.savedSeqs.get(workerId) ?? 0;
    const events = worker.events.filter((event) => event.seq > savedSeq);
    if (events.length > 0) {
      store.appendEvents(workerId, events);
      this.savedSeqs.set(workerId, events.at(-1)?.seq ?? savedSeq);
    }
    store.saveWorker(savedWorkerOf(worker));
  }
}
