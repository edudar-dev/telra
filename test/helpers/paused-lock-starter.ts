// A worker thread that takes a file lock and stops just before each file it removes, so
// that a test can interleave two starters in a chosen order.

import fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

const { lockPath, turn } = workerData as { lockPath: string; turn: Int32Array };
const port = parentPort;
if (!port) throw new Error("expected to run in a worker thread");

const unlinkSync = fs.unlinkSync;
let grantedTurns = 0;
fs.unlinkSync = (target) => {
  port.postMessage({ removing: String(target) });
  Atomics.wait(turn, 0, grantedTurns);
  grantedTurns = Atomics.load(turn, 0);
  unlinkSync(target);
};

const { tryAcquireFileLock } = await import("../../src/daemon/file-lock.ts");
port.postMessage({ acquired: tryAcquireFileLock(lockPath) !== null });
