// Saved workers on disk: a JSON file and an append-only event log for each.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkerEvent } from "../types.ts";
import type { SavedInbox, SavedState, SavedWorker, WorkerStore } from "../workers/worker-store.ts";
import { type FileLockHandle, readLockFile, tryAcquireFileLock } from "./file-lock.ts";
import { hostSuffix, parseHost } from "./host.ts";
import { ensurePrivateDir, ensurePrivateDirs, getRuntimeDir } from "./runtime.ts";
import { checkedEvent, checkedInbox, checkedWorker } from "./saved-shapes.ts";

const PRIVATE_FILE_MODE = 0o600;
const WORKERS_DIR = "workers";
const WORKER_SUFFIX = ".json";
const EVENTS_SUFFIX = ".events.jsonl";
const TEMPORARY_SUFFIX = ".tmp";

/**
 * The default runtime directory is in the temporary folder, which a reboot may clear, so
 * its state goes in the home folder. A chosen runtime directory keeps its state with it.
 */
export function resolveStateDir(runtimeDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const host = parseHost(env.TELRA_HOST);
  const chosen = env.TELRA_STATE_DIR?.trim();
  if (chosen) return chosen;
  const isDefault = path.resolve(runtimeDir) === path.resolve(getRuntimeDir({ TELRA_HOST: host }));
  return isDefault
    ? path.join(os.homedir(), `.telra${hostSuffix(host)}`)
    : path.join(runtimeDir, "state");
}

/** Every directory the store keeps files in, parents first. */
export function stateDirs(stateDir: string): string[] {
  return [stateDir, path.join(stateDir, WORKERS_DIR)];
}

/**
 * Claims the state directory for one daemon. `daemon.lock` cannot: two daemons with
 * different runtime directories can be given the same state.
 */
export function lockStateDir(stateDir: string): FileLockHandle {
  ensurePrivateDir(stateDir);
  const lockPath = path.join(stateDir, "state.lock");
  const lock = tryAcquireFileLock(lockPath);
  if (!lock) {
    const holder = readLockFile(lockPath)?.pid ?? "unknown";
    throw new Error(
      `Telra state directory ${stateDir} is in use by another daemon (pid=${holder}, lock ${lockPath})`,
    );
  }
  return lock;
}

function readIfPresent(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Replaces the file in one step, so a crash leaves the old contents or the new. */
export function writeJson(filePath: string, value: unknown): void {
  const temporary = `${filePath}${TEMPORARY_SUFFIX}`;
  // A file or link left at this predictable name would keep someone's access to what is saved.
  fs.rmSync(temporary, { force: true });
  fs.writeFileSync(temporary, JSON.stringify(value), { mode: PRIVATE_FILE_MODE, flag: "wx" });
  fs.renameSync(temporary, filePath);
}

/** A crash can leave half a line at the end; it is cut off so that appending stays valid. */
function readEventLog(filePath: string): WorkerEvent[] {
  const text = readIfPresent(filePath) ?? "";
  const complete = text.slice(0, text.lastIndexOf("\n") + 1);
  if (complete.length < text.length) fs.truncateSync(filePath, Buffer.byteLength(complete));
  return complete
    .split("\n")
    .filter(Boolean)
    .map((line) => checkedEvent(JSON.parse(line)));
}

export class FileWorkerStore implements WorkerStore {
  private stateDir: string;
  private workersDir: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    this.workersDir = path.join(stateDir, WORKERS_DIR);
    ensurePrivateDirs(stateDirs(stateDir));
  }

  load(): SavedState {
    this.removeLeftovers();
    const workers: SavedState["workers"] = [];
    for (const name of fs.readdirSync(this.workersDir)) {
      if (!name.endsWith(WORKER_SUFFIX)) continue;
      const filePath = path.join(this.workersDir, name);
      try {
        const worker = checkedWorker(JSON.parse(fs.readFileSync(filePath, "utf8")));
        workers.push({ worker, events: readEventLog(this.eventsPath(worker.workerId)) });
      } catch (err) {
        // One damaged worker must not keep the others, or the daemon, from starting.
        process.stderr.write(`Could not restore ${filePath}: ${err}\n`);
      }
    }
    return { workers, inbox: this.loadInbox() };
  }

  appendEvents(workerId: string, events: readonly WorkerEvent[]): void {
    const lines = events.map((event) => `${JSON.stringify(event)}\n`).join("");
    const filePath = this.eventsPath(workerId);
    const size = fs.statSync(filePath, { throwIfNoEntry: false })?.size ?? 0;
    try {
      fs.appendFileSync(filePath, lines, { mode: PRIVATE_FILE_MODE });
    } catch (err) {
      // The caller retries the whole batch, which must not continue half a line.
      if (fs.existsSync(filePath)) fs.truncateSync(filePath, size);
      throw err;
    }
  }

  saveWorker(worker: SavedWorker): void {
    writeJson(path.join(this.workersDir, `${worker.workerId}${WORKER_SUFFIX}`), worker);
  }

  removeWorker(workerId: string): void {
    fs.rmSync(path.join(this.workersDir, `${workerId}${WORKER_SUFFIX}`), { force: true });
    fs.rmSync(this.eventsPath(workerId), { force: true });
  }

  saveInbox(inbox: SavedInbox): void {
    writeJson(path.join(this.stateDir, "inbox.json"), inbox);
  }

  /** A crash can leave a log or a half-written file that no worker will ever claim. */
  private removeLeftovers(): void {
    const names = new Set(fs.readdirSync(this.workersDir));
    for (const name of names) {
      const orphaned =
        name.endsWith(EVENTS_SUFFIX) &&
        !names.has(`${name.slice(0, -EVENTS_SUFFIX.length)}${WORKER_SUFFIX}`);
      if (orphaned || name.endsWith(TEMPORARY_SUFFIX)) {
        fs.rmSync(path.join(this.workersDir, name), { force: true });
      }
    }
  }

  private loadInbox(): SavedInbox {
    const filePath = path.join(this.stateDir, "inbox.json");
    const text = readIfPresent(filePath);
    try {
      if (text !== undefined) return checkedInbox(JSON.parse(text));
    } catch (err) {
      process.stderr.write(`Could not restore ${filePath}: ${err}\n`);
    }
    return { messages: [], deliveredIds: [] };
  }

  private eventsPath(workerId: string): string {
    return path.join(this.workersDir, `${workerId}${EVENTS_SUFFIX}`);
  }
}
