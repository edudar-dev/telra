import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { startDaemon } from "../src/daemon.ts";
import {
  createManager,
  delay,
  MOCK_ACP,
  runCtl,
  waitForStatus,
} from "./helpers/worker-test-utils.ts";

describe("worker-ctl wait modes (--until-message and --all-idle) and 10-hop default", () => {
  it("--until-message ignores intermediate peer idle transitions, wakes on main_message or worker_error, and exits 124 on timeout", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tether-wait-msg-"));
    const daemon = await startDaemon({
      runtimeDir,
      transport: "unix",
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      enableLoopbackMcp: true,
    });
    try {
      const conv = "conv-until-msg";
      const workerA = await daemon.manager.spawnWorker({
        conversation_id: conv,
        name: "worker-a",
        prompt: "ready",
      });
      const workerB = await daemon.manager.spawnWorker({
        conversation_id: conv,
        name: "worker-b",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(daemon.manager, workerA.worker_id, "idle"),
        waitForStatus(daemon.manager, workerB.worker_id, "idle"),
      ]);

      // Start --until-message while both workers are idle, then kick off a 3-hop A <-> B exchange ending in post_message("main", "loop-complete")
      const waitPromise = runCtl(runtimeDir, [
        "wait",
        "--until-message",
        "--conversation-id",
        conv,
        "--timeout",
        "5",
      ]);
      await delay(50);
      await daemon.manager.followUpWorker(
        workerA.worker_id,
        "[REPLY:@worker-b BOUNCE:2:main]",
        false,
        conv,
      );

      const waitRes = await waitPromise;
      assert.equal(waitRes.code, 0);
      const parsed = JSON.parse(waitRes.stdout) as {
        reason: string;
        message?: { body: string };
      };
      assert.equal(parsed.reason, "main_message");
      assert.equal(parsed.message?.body, "loop-complete");

      // Clear inbox and verify --until-message exits 124 on timeout even though both workers are idle
      daemon.manager.getMainMessages(true, conv);
      await Promise.all([
        waitForStatus(daemon.manager, workerA.worker_id, "idle"),
        waitForStatus(daemon.manager, workerB.worker_id, "idle"),
      ]);
      const timeoutRes = await runCtl(runtimeDir, [
        "wait",
        "--until-message",
        "--conversation-id",
        conv,
        "--timeout",
        "0.2",
      ]);
      assert.equal(timeoutRes.code, 124);
      assert.equal((JSON.parse(timeoutRes.stdout) as { reason: string }).reason, "timeout");

      // Verify --until-message wakes immediately on worker_error
      const errWaitPromise = runCtl(runtimeDir, [
        "wait",
        "--until-message",
        "--conversation-id",
        conv,
        "--timeout",
        "5",
      ]);
      await delay(40);
      await daemon.manager.followUpWorker(
        workerA.worker_id,
        "[ERROR_AFTER_CHUNK:boom]",
        false,
        conv,
      );
      const errRes = await errWaitPromise;
      assert.equal(errRes.code, 0);
      assert.equal((JSON.parse(errRes.stdout) as { reason: string }).reason, "worker_error");

      // Conflicting wait mode flags exit 2
      const conflictRes = await runCtl(runtimeDir, [
        "wait",
        "--until-message",
        "--all-idle",
        "--conversation-id",
        conv,
      ]);
      assert.equal(conflictRes.code, 2);
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("--all-idle waits through multi-hop peer exchanges, queued peer messages, and pending permissions", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tether-wait-all-idle-"));
    const daemon = await startDaemon({
      runtimeDir,
      transport: "unix",
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      enableLoopbackMcp: true,
    });
    try {
      const conv = "conv-all-idle";
      const workerA = await daemon.manager.spawnWorker({
        conversation_id: conv,
        name: "worker-a",
        prompt: "ready",
      });
      const workerB = await daemon.manager.spawnWorker({
        conversation_id: conv,
        name: "worker-b",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(daemon.manager, workerA.worker_id, "idle"),
        waitForStatus(daemon.manager, workerB.worker_id, "idle"),
      ]);

      // 1) Multi-hop A <-> B exchange with all_idle must exercise the live listener and ignore intermediate idle transitions
      let idleTransitions = 0;
      let resolvedAllIdle = false;
      const onStatus = (_workerId: string, status: string) => {
        if (status === "idle" && !resolvedAllIdle) {
          idleTransitions += 1;
        }
      };
      daemon.manager.on("worker_status", onStatus);
      await daemon.manager.followUpWorker(
        workerA.worker_id,
        "[REPLY:@worker-b BOUNCE:3:idle]",
        false,
        conv,
      );
      const liveWait = await daemon.manager.waitForEvent({
        conversationId: conv,
        mode: "all_idle",
        timeoutSec: 5,
      });
      resolvedAllIdle = true;
      daemon.manager.off("worker_status", onStatus);
      assert.equal(liveWait.reason, "all_idle");
      assert.ok(
        idleTransitions >= 3,
        `expected at least 3 intermediate idle transitions before all_idle, got ${idleTransitions}`,
      );
      const resA = daemon.manager.getWorkerResult(workerA.worker_id, undefined, conv).final_message;
      const resB = daemon.manager.getWorkerResult(workerB.worker_id, undefined, conv).final_message;
      assert.ok(
        resA.includes("loop-settled") || resB.includes("loop-settled"),
        "expected multi-hop bounce to finish before all_idle returned",
      );

      // 2) Mixing an idle worker ID with an unknown ID must not falsely resolve all_idle
      const missingIdWait = await daemon.manager.waitForEvent({
        ids: [workerA.worker_id, "w-does-not-exist"],
        conversationId: conv,
        mode: "all_idle",
        timeoutSec: 0.2,
      });
      assert.equal(missingIdWait.reason, "timeout");

      // 3) Pending permission + queued peer message on workerB keeps --all-idle waiting until resolved and drained
      await daemon.manager.followUpWorker(workerB.worker_id, "[ASK_PERMISSION]", false, conv);
      await waitForStatus(daemon.manager, workerB.worker_id, "needs_permission");
      const queued = await daemon.manager.handlePostMessage(
        workerA.worker_id,
        workerB.worker_id,
        "after-perm-followup",
      );
      assert.equal(queued.delivered, "queued");

      // Should time out while workerB is waiting on permission + queued peer message
      const blockedTimeout = await runCtl(runtimeDir, [
        "wait",
        "--all-idle",
        "--conversation-id",
        conv,
        "--timeout",
        "0.2",
      ]);
      assert.equal(blockedTimeout.code, 124);

      // Start --all-idle and wait for worker-ctl to connect while workerB is still blocked on needs_permission
      const drainedPromise = runCtl(runtimeDir, [
        "wait",
        "--all-idle",
        "--conversation-id",
        conv,
        "--timeout",
        "5",
      ]);
      await delay(150);
      const perm = daemon.manager.pollEvents(workerB.worker_id, 0, conv).pending_permissions[0];
      assert.ok(perm);
      daemon.manager.resolvePermission(workerB.worker_id, perm.request_id, "allow", conv);

      const drainedRes = await drainedPromise;
      assert.equal(drainedRes.code, 0);
      assert.equal((JSON.parse(drainedRes.stdout) as { reason: string }).reason, "all_idle");
      assert.match(
        daemon.manager.getWorkerResult(workerB.worker_id, undefined, conv).final_message,
        /after-perm-followup/,
      );
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("allows a 4-cycle (8-hop) @mention loop to complete under the default maxAutoMentionHops (10)", async () => {
    const manager = createManager();
    try {
      const conv = "conv-8hops";
      const impl = await manager.spawnWorker({
        conversation_id: conv,
        name: "impl",
        prompt: "ready",
      });
      const rev = await manager.spawnWorker({
        conversation_id: conv,
        name: "rev",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(manager, impl.worker_id, "idle"),
        waitForStatus(manager, rev.worker_id, "idle"),
      ]);

      // BOUNCE:7:idle => initial handoff (hop 1) + 7 bounces = 8 total hops (4 full cycles)
      await manager.followUpWorker(impl.worker_id, "[REPLY:@rev BOUNCE:7:idle]", false, conv);
      const settled = await manager.waitForEvent({
        conversationId: conv,
        mode: "all_idle",
        timeoutSec: 5,
      });
      assert.equal(settled.reason, "all_idle");

      const implResult = manager.getWorkerResult(impl.worker_id, undefined, conv);
      const revResult = manager.getWorkerResult(rev.worker_id, undefined, conv);
      assert.ok(
        implResult.final_message.includes("loop-settled") ||
          revResult.final_message.includes("loop-settled"),
        "expected 8-hop loop to complete without hitting hop limit",
      );
      assert.equal(
        implResult.warnings.some((w) => w.includes("Auto-mention hop limit")),
        false,
      );
      assert.equal(
        revResult.warnings.some((w) => w.includes("Auto-mention hop limit")),
        false,
      );
    } finally {
      await manager.shutdown();
    }
  });
});
