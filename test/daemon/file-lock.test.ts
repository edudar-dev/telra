import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Worker } from "node:worker_threads";
import { tryAcquireFileLock } from "../../src/daemon/file-lock.ts";

const STARTER = new URL("../helpers/paused-lock-starter.ts", import.meta.url);
const DEAD_PID = 2 ** 30;

type StarterReport = { removing: string } | { acquired: boolean };

/** A starter in its own thread that runs only while this test lets it. */
function pausedStarter(lockPath: string) {
  const turn = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const worker = new Worker(STARTER, { workerData: { lockPath, turn } });
  const nextReport = async (): Promise<StarterReport> => (await once(worker, "message"))[0];
  let latest = nextReport();
  const resume = () => {
    latest = nextReport();
    Atomics.add(turn, 0, 1);
    Atomics.notify(turn, 0);
  };
  return {
    async runUntilFirstRemoval(): Promise<void> {
      await latest;
    },
    /** Runs until it is about to remove `target`, or has finished. */
    async runUntilRemoving(target: string): Promise<void> {
      let report = await latest;
      while ("removing" in report && report.removing !== target) {
        resume();
        report = await latest;
      }
    },
    async finish(): Promise<boolean> {
      let report = await latest;
      while ("removing" in report) {
        resume();
        report = await latest;
      }
      return report.acquired;
    },
    stop: () => worker.terminate(),
  };
}

function writeStaleLock(lockPath: string): void {
  const createdAt = new Date().toISOString();
  fs.writeFileSync(lockPath, JSON.stringify({ pid: DEAD_PID, token: "stale", createdAt }));
}

/** Leaves beside a stale lock whatever a starter that crashed while reclaiming it would. */
async function abandonReclaim(lockPath: string): Promise<string[]> {
  writeStaleLock(lockPath);
  const starter = pausedStarter(lockPath);
  try {
    await starter.runUntilRemoving(lockPath);
  } finally {
    await starter.stop();
  }
  // What it left now belongs to a process that is gone.
  const dir = path.dirname(lockPath);
  const left = fs.readdirSync(dir).map((name) => path.join(dir, name));
  const guards = left.filter((file) => file !== lockPath);
  for (const guard of guards) writeStaleLock(guard);
  return guards;
}

describe("file lock", () => {
  // A starter that crashed while reclaiming leaves a stale guard beside the stale lock.
  it("gives a stale lock to one of two starters that both find a stale reclaim guard", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-lock-"));
    const lockPath = path.join(dir, "daemon.lock");
    await abandonReclaim(lockPath);
    const starters: ReturnType<typeof pausedStarter>[] = [];
    try {
      const late = pausedStarter(lockPath);
      starters.push(late);
      await late.runUntilFirstRemoval();

      const early = pausedStarter(lockPath);
      starters.push(early);
      await early.runUntilRemoving(lockPath);

      await late.runUntilRemoving(lockPath);
      const winners = [await early.finish(), await late.finish()].filter(Boolean);
      assert.equal(winners.length, 1);
    } finally {
      await Promise.all(starters.map((s) => s.stop()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reclaims a stale lock although an earlier reclaimer died part way", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-lock-"));
    const lockPath = path.join(dir, "daemon.lock");
    try {
      await abandonReclaim(lockPath);

      const lock = tryAcquireFileLock(lockPath);
      assert.ok(lock, "expected the abandoned reclaim not to block a new one");
      assert.deepEqual(fs.readdirSync(dir), ["daemon.lock"]);
      lock.release();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Windows refuses to delete a file that a scanner has open.
  it("keeps the lock it took when a dead reclaimer's guard cannot be removed", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-lock-"));
    const lockPath = path.join(dir, "daemon.lock");
    try {
      const guards = await abandonReclaim(lockPath);
      assert.equal(guards.length, 1);
      for (const method of ["rmSync", "unlinkSync"] as const) {
        const remove = fs[method];
        t.mock.method(fs, method, (target: string) => {
          if (guards.includes(target)) {
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          }
          remove(target);
        });
      }

      const lock = tryAcquireFileLock(lockPath);
      assert.ok(lock, "expected a leftover guard not to cost the lock");
      lock.release();
      assert.equal(fs.existsSync(lockPath), false);
    } finally {
      t.mock.restoreAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
