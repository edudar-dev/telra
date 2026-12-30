import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { pathToFileURL } from "node:url";
import { daemonHttpRequest } from "../../src/daemon/daemon-client.ts";
import { ensureDaemonRunning } from "../../src/daemon/daemon-launch.ts";
import { type RunningDaemon, startDaemon } from "../../src/daemon.ts";
import { isProcessAlive } from "../../src/daemon/file-lock.ts";
import {
  getDaemonLockPath,
  getRuntimeFilePath,
  getSocketPath,
  writeRuntimeInfo,
} from "../../src/daemon/runtime.ts";
import { createManager, MOCK_ACP, waitForStatus } from "../helpers/worker-test-utils.ts";

const IDLE_PERIOD_MS = 60_000;
const SHORT_IDLE_PERIOD_MS = 300;
const EXIT_DEADLINE_MS = 10_000;
const POLL_MS = 20;
const CLIENT_PATIENCE_MS = 200;

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + EXIT_DEADLINE_MS;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

describe("work that holds the daemon open", () => {
  it("counts open workers and undelivered messages to main", async () => {
    const manager = createManager();
    await manager.start();
    try {
      assert.equal(manager.holdsUnfinishedWork(), false);

      const { worker_id } = await manager.spawnWorker({ prompt: "hello", conversation_id: "c" });
      await waitForStatus(manager, worker_id, "idle");
      assert.equal(manager.holdsUnfinishedWork(), true, "a finished worker still has a result");

      await manager.handlePostMessage(worker_id, "main", "done");
      await manager.closeWorker(worker_id);
      assert.equal(manager.holdsUnfinishedWork(), true, "the message has not been delivered");

      await manager.waitForEvent({ conversationId: "c", timeoutSec: 1 });
      assert.equal(manager.holdsUnfinishedWork(), false);
    } finally {
      await manager.shutdown();
    }
  });
});

describe("daemon idle exit", () => {
  let runtimeDir: string;
  let daemon: RunningDaemon | undefined;

  beforeEach(() => {
    // Short on POSIX, where a Unix socket path has to stay under 100 bytes.
    const base = process.platform === "win32" ? os.tmpdir() : "/tmp";
    runtimeDir = fs.mkdtempSync(path.join(base, "telra-idle-"));
  });

  afterEach(async () => {
    mock.timers.reset();
    await daemon?.close();
    daemon = undefined;
    await stopSpawnedDaemon();
    delete process.env.TELRA_IDLE_TIMEOUT_MS;
    // Windows can hold daemon.log for a moment after its process has gone.
    fs.rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 10 });
  });

  async function stopSpawnedDaemon(): Promise<void> {
    if (!fs.existsSync(getRuntimeFilePath(runtimeDir))) return;
    const info = JSON.parse(fs.readFileSync(getRuntimeFilePath(runtimeDir), "utf8"));
    if (info.pid === process.pid) return;
    await daemonHttpRequest(info, "POST", "/shutdown", {}).catch(() => {});
    await until(() => !isProcessAlive(info.pid), "the spawned daemon exits");
  }

  // Records the ACP process ID and, when lingering, ignores the request to exit.
  function acpOptions(linger = false) {
    const pidFile = path.join(runtimeDir, "acp.pid");
    const preload = path.join(runtimeDir, "preload.mjs");
    fs.writeFileSync(
      preload,
      `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
${linger ? "setInterval(() => {}, 1_000);" : ""}`,
    );
    return {
      acpCommand: process.execPath,
      acpArgs: ["--import", pathToFileURL(preload).href, MOCK_ACP],
      sandbox: false,
      acpPid: () => Number(fs.readFileSync(pidFile, "utf8")),
    };
  }

  async function spawnFinishedWorker(running: RunningDaemon): Promise<string> {
    const res = await daemonHttpRequest<{ worker_id: string }>(
      running.info,
      "POST",
      "/workers/spawn",
      { prompt: "hello", conversation_id: "c" },
    );
    await waitForStatus(running.manager, res.data.worker_id, "idle");
    return res.data.worker_id;
  }

  it("stays up for an open worker, then exits and removes what it created", async () => {
    const acp = acpOptions();
    const onIdleExit = mock.fn();
    daemon = await startDaemon({
      runtimeDir,
      ...acp,
      idleTimeoutMs: IDLE_PERIOD_MS,
      onIdleExit,
    });
    const workerId = await spawnFinishedWorker(daemon);

    mock.timers.enable({ apis: ["setTimeout"] });
    await daemonHttpRequest(daemon.info, "GET", "/health");
    mock.timers.tick(IDLE_PERIOD_MS);
    assert.equal(fs.existsSync(getRuntimeFilePath(runtimeDir)), true);

    await daemonHttpRequest(daemon.info, "POST", "/workers/close", { worker_id: workerId });
    mock.timers.tick(IDLE_PERIOD_MS);
    mock.timers.reset();
    await until(() => onIdleExit.mock.callCount() === 1, "the idle exit completes");

    for (const file of [getRuntimeFilePath, getSocketPath, getDaemonLockPath]) {
      assert.equal(fs.existsSync(file(runtimeDir)), false, file(runtimeDir));
    }
    await until(() => !isProcessAlive(acp.acpPid()), "the ACP process exits");
  });

  it("keeps a message to main that an abandoned wait never received", async () => {
    daemon = await startDaemon({ runtimeDir, ...acpOptions(), idleTimeoutMs: IDLE_PERIOD_MS });
    const { manager, info } = daemon;
    const workerId = await spawnFinishedWorker(daemon);
    const abandoned = daemonHttpRequest(
      info,
      "GET",
      "/wait?conversation_id=c&mode=until_message&timeout=60",
      undefined,
      CLIENT_PATIENCE_MS,
    );
    await assert.rejects(abandoned, /timed out/);
    await until(() => manager.listenerCount("main_message") === 0, "the wait is dropped");

    await manager.handlePostMessage(workerId, "main", "done");
    await manager.closeWorker(workerId);

    assert.equal(manager.holdsUnfinishedWork(), true);
  });

  it("starts a new daemon for a call that arrives during an idle exit", async () => {
    const acp = acpOptions(true);
    daemon = await startDaemon({ runtimeDir, ...acp, idleTimeoutMs: SHORT_IDLE_PERIOD_MS });
    const workerId = await spawnFinishedWorker(daemon);
    await daemonHttpRequest(daemon.info, "POST", "/workers/close", { worker_id: workerId });
    await until(() => !fs.existsSync(getRuntimeFilePath(runtimeDir)), "the idle exit begins");
    assert.equal(fs.existsSync(getDaemonLockPath(runtimeDir)), true, "still shutting down");

    const next = await ensureDaemonRunning({ runtimeDir });

    assert.notEqual(next.pid, process.pid);
    assert.equal((await daemonHttpRequest(next, "GET", "/health")).status, 200);
  });

  it("starts a new daemon when the old one stops while being probed", async () => {
    const leaving = net.createServer((socket) => {
      fs.rmSync(getRuntimeFilePath(runtimeDir));
      leaving.close();
      socket.destroy();
    });
    await new Promise<void>((resolve) => leaving.listen(0, "127.0.0.1", resolve));
    const { port } = leaving.address() as net.AddressInfo;
    writeRuntimeInfo(
      {
        transport: "tcp",
        port,
        token: "old",
        pid: process.pid,
        startedAt: "",
        processPerSession: false,
      },
      runtimeDir,
    );

    const next = await ensureDaemonRunning({ runtimeDir });

    assert.notEqual(next.pid, process.pid);
  });

  it("ends the daemon process", async () => {
    process.env.TELRA_IDLE_TIMEOUT_MS = String(SHORT_IDLE_PERIOD_MS);
    const first = await ensureDaemonRunning({ runtimeDir });

    await until(() => !isProcessAlive(first.pid), "the idle daemon process exits");

    assert.equal(fs.existsSync(getRuntimeFilePath(runtimeDir)), false);
    const second = await ensureDaemonRunning({ runtimeDir });
    assert.notEqual(second.pid, first.pid);
  });
});
