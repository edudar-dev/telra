import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { startDaemon } from "../../src/daemon.ts";
import { FileWorkerStore, resolveStateDir } from "../../src/daemon/file-worker-store.ts";
import { getRuntimeDir } from "../../src/daemon/runtime.ts";
import { MOCK_ACP, waitForStatus } from "../helpers/worker-test-utils.ts";

const CONVERSATION = "conv-daemon-restore";

function temporaryDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-w-"));
}

function start(runtimeDir: string, stateDir?: string) {
  return startDaemon({
    runtimeDir,
    stateDir,
    acpCommand: process.execPath,
    acpArgs: [MOCK_ACP],
    sandbox: false,
  });
}

describe("the daemon's saved workers", () => {
  it("brings workers back after the daemon restarts, in private files", async () => {
    const runtimeDir = temporaryDir();
    try {
      const first = await start(runtimeDir);
      const { worker_id: id } = await first.manager.spawnWorker({
        conversation_id: CONVERSATION,
        prompt: "hello",
      });
      await waitForStatus(first.manager, id, "idle");
      await first.close();

      const second = await start(runtimeDir);
      try {
        assert.equal(second.manager.getWorkerResult(id).final_message, "echo:hello");
        const saved = path.join(runtimeDir, "state", "workers", `${id}.json`);
        if (process.platform !== "win32") assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
        await second.manager.closeWorker(id);
      } finally {
        await second.close();
      }

      const third = await start(runtimeDir);
      try {
        assert.deepEqual(third.manager.listWorkers(), []);
      } finally {
        await third.close();
      }
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("saves in a chosen state directory", async () => {
    const runtimeDir = temporaryDir();
    const stateDir = temporaryDir();
    try {
      const daemon = await start(runtimeDir, stateDir);
      const { worker_id: id } = await daemon.manager.spawnWorker({ prompt: "hello" });
      await waitForStatus(daemon.manager, id, "idle");
      await daemon.close();
      assert.ok(fs.existsSync(path.join(stateDir, "workers", `${id}.json`)));
      assert.ok(!fs.existsSync(path.join(runtimeDir, "state")));
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("refuses to share a state directory with a running daemon", async () => {
    const runtimeDir = temporaryDir();
    const otherRuntimeDir = temporaryDir();
    const stateDir = temporaryDir();
    try {
      const first = await start(runtimeDir, stateDir);
      try {
        await assert.rejects(async () => {
          // Closed if it starts after all, so a regression fails instead of hanging.
          await (await start(otherRuntimeDir, stateDir)).close();
        }, /state directory .* in use/);
      } finally {
        await first.close();
      }
      await (await start(otherRuntimeDir, stateDir)).close();
    } finally {
      for (const dir of [runtimeDir, otherRuntimeDir, stateDir]) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("keeps state out of the temporary folder for the default runtime directory", () => {
    const env = { TELRA_STATE_DIR: "" };
    const custom = temporaryDir();
    fs.rmdirSync(custom);
    assert.equal(resolveStateDir(custom, env), path.join(custom, "state"));
    assert.equal(resolveStateDir(getRuntimeDir(), env), path.join(os.homedir(), ".telra"));
    assert.equal(resolveStateDir(custom, { TELRA_STATE_DIR: "/elsewhere" }), "/elsewhere");
  });

  it("drops an event cut off by a crash and skips an unreadable worker", () => {
    const dir = temporaryDir();
    try {
      const store = new FileWorkerStore(dir);
      store.appendEvents("w-1", [{ seq: 1, ts: "t", type: "warning" }]);
      fs.appendFileSync(path.join(dir, "workers", "w-1.events.jsonl"), '{"seq":2,"ts');
      fs.writeFileSync(path.join(dir, "workers", "w-1.json"), '{"workerId":"w-1"}');
      fs.writeFileSync(path.join(dir, "workers", "w-2.json"), "{");

      const loaded = store.load();
      assert.deepEqual(
        loaded.workers.map(({ worker, events }) => [worker.workerId, events.length]),
        [["w-1", 1]],
      );
      store.appendEvents("w-1", [{ seq: 2, ts: "t", type: "warning" }]);
      assert.equal(store.load().workers[0]?.events.length, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
