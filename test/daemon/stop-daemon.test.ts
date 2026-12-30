import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { daemonHttpRequest } from "../../src/daemon/daemon-client.ts";
import { ensureDaemonRunning } from "../../src/daemon/daemon-launch.ts";
import { isProcessAlive } from "../../src/daemon/file-lock.ts";
import { getDaemonLockPath, getRuntimeFilePath, getSocketPath } from "../../src/daemon/runtime.ts";
import { type RunningDaemon, startDaemon } from "../../src/daemon.ts";
import { createManager, MOCK_ACP, runCtl, waitForStatus } from "../helpers/worker-test-utils.ts";

const WAIT_TIMEOUT_SEC = 30;
const DEADLINE_MS = 5_000;
const POLL_MS = 20;

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + DEADLINE_MS;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

describe("stopping the daemon with a wait in progress", () => {
  let runtimeDir: string;
  let daemon: RunningDaemon | undefined;

  beforeEach(() => {
    // Short on POSIX, where a Unix socket path has to stay under 100 bytes.
    const base = process.platform === "win32" ? os.tmpdir() : "/tmp";
    runtimeDir = fs.mkdtempSync(path.join(base, "telra-stop-"));
  });

  afterEach(async () => {
    await daemon?.close();
    daemon = undefined;
    if (fs.existsSync(getRuntimeFilePath(runtimeDir))) {
      const info = JSON.parse(fs.readFileSync(getRuntimeFilePath(runtimeDir), "utf8"));
      if (info.pid !== process.pid) {
        await daemonHttpRequest(info, "POST", "/shutdown", {}).catch(() => {});
        await until(() => !isProcessAlive(info.pid), "the spawned daemon exits");
      }
    }
    fs.rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 10 });
  });

  it("ends pending telra-ctl waits, releases daemon.lock, and lets the next call start a new daemon", async () => {
    daemon = await startDaemon({
      runtimeDir,
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      idleTimeoutMs: 0,
    });

    const pendingWait = runCtl(runtimeDir, [
      "wait",
      "--until-message",
      "--conversation-id",
      "conv-stop",
      "--timeout",
      String(WAIT_TIMEOUT_SEC),
    ]);
    await until(
      () => daemon?.manager.listenerCount("main_message") === 1,
      "the wait request attaches to the daemon",
    );

    const stopRes = await runCtl(runtimeDir, ["stop-daemon"]);
    assert.equal(stopRes.code, 0, stopRes.stderr);

    const waitRes = await pendingWait;
    assert.equal(waitRes.code, 124, waitRes.stderr);
    assert.equal((JSON.parse(waitRes.stdout) as { reason: string }).reason, "timeout");

    await until(() => !fs.existsSync(getDaemonLockPath(runtimeDir)), "daemon.lock is released");
    for (const file of [getRuntimeFilePath, getSocketPath, getDaemonLockPath]) {
      assert.equal(fs.existsSync(file(runtimeDir)), false, file(runtimeDir));
    }

    const next = await ensureDaemonRunning({ runtimeDir, startupTimeoutMs: DEADLINE_MS });
    assert.notEqual(next.pid, process.pid);
    assert.equal((await daemonHttpRequest(next, "GET", "/health")).status, 200);
  });

  it("ends pending manager waits on shutdown, preserves undelivered messages, and resets on start", async () => {
    const manager = createManager();
    await manager.start();
    try {
      const { worker_id } = await manager.spawnWorker({ prompt: "hello", conversation_id: "c" });
      await waitForStatus(manager, worker_id, "idle");

      const pending = manager.waitForEvent({
        conversationId: "c",
        mode: "until_message",
        timeoutSec: WAIT_TIMEOUT_SEC,
      });
      await manager.shutdown();

      assert.equal((await pending).reason, "timeout");
      assert.equal(manager.listenerCount("main_message"), 0);

      await manager.handlePostMessage(worker_id, "main", "keep-me");
      await manager.closeWorker(worker_id);
      const afterShutdown = await manager.waitForEvent({
        conversationId: "c",
        mode: "until_message",
        timeoutSec: WAIT_TIMEOUT_SEC,
      });
      assert.equal(afterShutdown.reason, "timeout");
      assert.equal(manager.holdsUnfinishedWork(), true);

      await manager.start();
      const afterRestart = await manager.waitForEvent({
        conversationId: "c",
        mode: "until_message",
        timeoutSec: 1,
      });
      assert.equal(afterRestart.reason, "main_message");
      assert.equal(afterRestart.message?.body, "keep-me");
    } finally {
      await manager.shutdown();
    }
  });
});
