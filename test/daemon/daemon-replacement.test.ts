import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { type BuildIdentity, runningBuild } from "../../src/daemon/daemon-build.ts";
import { daemonHttpRequest } from "../../src/daemon/daemon-client.ts";
import { ensureCurrentDaemonRunning } from "../../src/daemon/daemon-replacement.ts";
import { isProcessAlive } from "../../src/daemon/file-lock.ts";
import { readRuntimeInfo } from "../../src/daemon/runtime.ts";
import { type RunningDaemon, startDaemon } from "../../src/daemon.ts";
import { MOCK_ACP, waitForStatus } from "../helpers/worker-test-utils.ts";

const CONVERSATION = "c";
const EXIT_DEADLINE_MS = 10_000;
const POLL_MS = 20;
const ROUNDS = 5;
const CALLERS = 8;
const STAGGER_MS = 1;
const OLD_BUILD: BuildIdentity = { ...runningBuild(), buildId: "0ldbu1d" };

describe("replacing a daemon from another build", () => {
  let runtimeDir: string;
  let daemon: RunningDaemon | undefined;

  beforeEach(() => {
    // Short on POSIX, where a Unix socket path has to stay under 100 bytes.
    const base = process.platform === "win32" ? os.tmpdir() : "/tmp";
    runtimeDir = fs.mkdtempSync(path.join(base, "telra-swap-"));
  });

  afterEach(async () => {
    await stopDaemons();
    fs.rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 10 });
  });

  async function stopDaemons(): Promise<void> {
    const info = readRuntimeInfo(runtimeDir);
    if (info && info.pid !== process.pid) {
      await daemonHttpRequest(info, "POST", "/shutdown", {});
      const deadline = Date.now() + EXIT_DEADLINE_MS;
      while (isProcessAlive(info.pid)) {
        assert.ok(Date.now() < deadline, "the spawned daemon did not exit");
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
    }
    await daemon?.close();
    daemon = undefined;
  }

  async function startBuild(build: BuildIdentity): Promise<RunningDaemon> {
    daemon = await startDaemon({
      runtimeDir,
      build,
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
    });
    return daemon;
  }

  async function spawnFinishedWorker(running: RunningDaemon): Promise<string> {
    const { worker_id } = await running.manager.spawnWorker({
      prompt: "hello",
      conversation_id: CONVERSATION,
    });
    await waitForStatus(running.manager, worker_id, "idle");
    return worker_id;
  }

  async function assertKept(running: RunningDaemon, caller?: BuildIdentity): Promise<void> {
    const info = await ensureCurrentDaemonRunning({ runtimeDir, caller });
    assert.equal(info.token, running.info.token);
    assert.equal((await daemonHttpRequest(info, "GET", "/health")).status, 200);
  }

  it("replaces an idle daemon of an older build", async () => {
    const old = await startBuild(OLD_BUILD);

    const info = await ensureCurrentDaemonRunning({ runtimeDir });

    assert.notEqual(info.token, old.info.token);
    const health = await daemonHttpRequest<Record<string, unknown>>(info, "GET", "/health");
    assert.equal(health.data.build_id, runningBuild().buildId);
    assert.equal(health.data.install_root, runningBuild().installRoot);
  });

  it("serves every caller that overlaps a replacement", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const old = await startBuild(OLD_BUILD);

      // Settled, so that cleanup never runs while a caller is still starting a daemon.
      const callers = await Promise.allSettled(
        Array.from({ length: CALLERS }, async (_, index) => {
          await new Promise((r) => setTimeout(r, index * STAGGER_MS));
          return ensureCurrentDaemonRunning({ runtimeDir });
        }),
      );

      for (const caller of callers) {
        assert.equal(caller.status, "fulfilled", String((caller as PromiseRejectedResult).reason));
        assert.notEqual(caller.value.token, old.info.token);
      }
      await stopDaemons();
    }
  });

  it("replaces an idle daemon of another version", async () => {
    const old = await startBuild({ ...runningBuild(), version: "0.0.1" });

    const info = await ensureCurrentDaemonRunning({ runtimeDir });

    assert.notEqual(info.token, old.info.token);
  });

  it("keeps a daemon of the same build", async () => {
    await assertKept(await startBuild(runningBuild()));
  });

  it("keeps a daemon started from another folder", async () => {
    await assertKept(await startBuild({ ...OLD_BUILD, installRoot: "/elsewhere" }));
  });

  it("keeps a daemon of the installed build when the caller itself is older", async () => {
    await assertKept(await startBuild(runningBuild()), OLD_BUILD);
  });

  it("replaces a daemon whose workers are idle, keeping them", async () => {
    const old = await startBuild(OLD_BUILD);
    const workerId = await spawnFinishedWorker(old);

    const info = await ensureCurrentDaemonRunning({ runtimeDir });

    assert.notEqual(info.token, old.info.token);
    const res = await daemonHttpRequest<{ final_message: string }>(
      info,
      "GET",
      `/result?worker_id=${workerId}`,
    );
    assert.equal(res.data.final_message, "echo:hello");
  });

  it("keeps a daemon that holds a running turn", async () => {
    const old = await startBuild(OLD_BUILD);
    const workerId = await spawnFinishedWorker(old);
    await old.manager.followUpWorker(workerId, "[SLOW_TASK]");

    await assertKept(old);
  });

  it("keeps a daemon that holds an undelivered message", async () => {
    const old = await startBuild(OLD_BUILD);
    const workerId = await spawnFinishedWorker(old);
    await old.manager.handlePostMessage(workerId, "main", "done");
    await old.manager.closeWorker(workerId);

    await assertKept(old);
  });

  it("keeps a daemon that is serving a wait", async () => {
    const old = await startBuild(OLD_BUILD);
    const abort = new AbortController();
    const waiting = daemonHttpRequest(
      old.info,
      "GET",
      `/wait?conversation_id=${CONVERSATION}&mode=until_message&timeout=1`,
    ).finally(() => abort.abort());
    while (old.manager.listenerCount("main_message") === 0 && !abort.signal.aborted) {
      await new Promise((r) => setTimeout(r, POLL_MS));
    }

    await assertKept(old);
    await waiting;
  });
});
