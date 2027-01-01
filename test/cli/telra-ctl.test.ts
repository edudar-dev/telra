import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { readRuntimeInfo } from "../../src/daemon/runtime.ts";
import { spawnScopedPair, startTestDaemon } from "../helpers/daemon-test-utils.ts";
import { runCtl, runMcpSession } from "../helpers/worker-test-utils.ts";

describe("daemon + telra-ctl wait", () => {
  it("refuses to list or stop another host's daemon through a shared runtime override", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      for (const command of ["list", "stop-daemon"]) {
        const result = await runCtl(runtimeDir, ["--host", "codex", command]);
        assert.notEqual(result.code, 0);
        assert.match(result.stderr, /antigravity.*codex/i);
      }
      const status = await runCtl(runtimeDir, ["status"]);
      assert.equal(status.code, 0, status.stderr);
      assert.equal(JSON.parse(status.stdout).pid, daemon.info.pid);
    } finally {
      await close();
    }
  });

  it("exits on worker idle", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const w1 = await daemon.manager.spawnWorker({ name: "w1", prompt: "quick-job" });
      const waitIdleOut = await runCtl(runtimeDir, [
        "wait",
        "--any",
        "--ids",
        w1.worker_id,
        "--timeout",
        "5",
      ]);
      assert.equal(waitIdleOut.code, 0, `telra-ctl failed: ${waitIdleOut.stderr}`);
      const waitIdleJson = JSON.parse(waitIdleOut.stdout);
      assert.equal(waitIdleJson.reason, "worker_idle");
      assert.equal(waitIdleJson.worker.worker_id, w1.worker_id);
    } finally {
      await close();
    }
  });

  it("exits on post_message('main', ...) before the worker reaches idle", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const w2 = await daemon.manager.spawnWorker({ name: "w2", prompt: "[POST_MAIN]" });
      const waitMsgOut = await runCtl(runtimeDir, [
        "wait",
        "--any",
        "--ids",
        w2.worker_id,
        "--timeout",
        "5",
      ]);
      assert.equal(waitMsgOut.code, 0, `telra-ctl failed: ${waitMsgOut.stderr}`);
      const waitMsgJson = JSON.parse(waitMsgOut.stdout);
      assert.equal(waitMsgJson.reason, "main_message");
      assert.equal(waitMsgJson.message.sender, w2.worker_id);
      assert.equal(waitMsgJson.message.body, "hello from worker");
    } finally {
      await close();
    }
  });

  it("lists and waits only on workers of the caller's conversation", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const wConvA = await daemon.manager.spawnWorker({
        conversation_id: "conv-ctl-a",
        name: "ctl-a",
        prompt: "quick-a",
      });
      const wConvB = await daemon.manager.spawnWorker({
        conversation_id: "conv-ctl-b",
        name: "ctl-b",
        prompt: "quick-b",
      });
      const listA = await runCtl(runtimeDir, ["list"], {
        ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-a",
      });
      assert.equal(listA.code, 0, `telra-ctl list failed: ${listA.stderr}`);
      const listAJson = JSON.parse(listA.stdout);
      assert.deepEqual(
        listAJson.workers.map((w: { worker_id: string }) => w.worker_id),
        [wConvA.worker_id],
      );

      const waitB = await runCtl(runtimeDir, ["wait", "--any", "--timeout", "5"], {
        ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-b",
      });
      assert.equal(waitB.code, 0, `telra-ctl wait conv-b failed: ${waitB.stderr}`);
      const waitBJson = JSON.parse(waitB.stdout);
      assert.equal(waitBJson.worker.worker_id, wConvB.worker_id);
    } finally {
      await close();
    }
  });
});

describe("closing workers over telra-ctl and MCP", () => {
  it("telra-ctl close enforces conversation scope and validates its arguments", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const { wConvA, wConvB } = await spawnScopedPair(daemon.manager);

      const noDaemonDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-no-daemon-"));
      try {
        const missingNoDaemon = await runCtl(noDaemonDir, ["close"]);
        assert.equal(missingNoDaemon.code, 2);
        assert.equal(readRuntimeInfo(noDaemonDir), null);

        const extraNoDaemon = await runCtl(noDaemonDir, [
          "close",
          wConvA.worker_id,
          wConvB.worker_id,
        ]);
        assert.equal(extraNoDaemon.code, 2);
        assert.equal(readRuntimeInfo(noDaemonDir), null);
      } finally {
        fs.rmSync(noDaemonDir, { recursive: true, force: true });
      }

      const missingIdClose = await runCtl(runtimeDir, ["close"]);
      assert.equal(missingIdClose.code, 2);

      const extraIdClose = await runCtl(runtimeDir, ["close", wConvA.worker_id, wConvB.worker_id]);
      assert.equal(extraIdClose.code, 2);

      const wrongEnvClose = await runCtl(runtimeDir, ["close", wConvA.worker_id], {
        ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-b",
      });
      assert.equal(wrongEnvClose.code, 1);
      assert.equal(JSON.parse(wrongEnvClose.stdout).error?.code, "WORKER_NOT_FOUND");

      const unscopedCtlClose = await runCtl(runtimeDir, ["close", wConvA.worker_id]);
      assert.equal(unscopedCtlClose.code, 1);
      assert.equal(JSON.parse(unscopedCtlClose.stdout).error?.code, "WORKER_NOT_FOUND");

      const explicitConvClose = await runCtl(runtimeDir, [
        "close",
        wConvA.worker_id,
        "--conversation-id",
        "conv-ctl-a",
      ]);
      assert.equal(
        explicitConvClose.code,
        0,
        `telra-ctl close failed: ${explicitConvClose.stderr}`,
      );
      assert.deepEqual(JSON.parse(explicitConvClose.stdout), {
        worker_id: wConvA.worker_id,
        status: "closed",
      });

      const envScopedClose = await runCtl(runtimeDir, ["close", wConvB.worker_id], {
        ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-b",
      });
      assert.equal(envScopedClose.code, 0, `telra-ctl close env failed: ${envScopedClose.stderr}`);
      assert.deepEqual(JSON.parse(envScopedClose.stdout), {
        worker_id: wConvB.worker_id,
        status: "closed",
      });
    } finally {
      await close();
    }
  });

  it("telra-ctl close --all closes a worker of another conversation", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const wConvC = await daemon.manager.spawnWorker({
        conversation_id: "conv-ctl-c",
        name: "ctl-c",
        prompt: "quick-c",
      });
      const allFlagClose = await runCtl(runtimeDir, ["close", wConvC.worker_id, "--all"], {
        ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-other",
      });
      assert.equal(allFlagClose.code, 0, `telra-ctl close --all failed: ${allFlagClose.stderr}`);
      assert.deepEqual(JSON.parse(allFlagClose.stdout), {
        worker_id: wConvC.worker_id,
        status: "closed",
      });

      const wConvC2 = await daemon.manager.spawnWorker({
        conversation_id: "conv-ctl-c2",
        name: "ctl-c2",
        prompt: "quick-c2",
      });
      const allFlagBeforeId = await runCtl(runtimeDir, ["close", "--all", wConvC2.worker_id]);
      assert.equal(allFlagBeforeId.code, 0);
      assert.deepEqual(JSON.parse(allFlagBeforeId.stdout), {
        worker_id: wConvC2.worker_id,
        status: "closed",
      });
    } finally {
      await close();
    }
  });

  it("MCP close_worker closes a worker of the conversation it names", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const wConvD = await daemon.manager.spawnWorker({
        conversation_id: "conv-ctl-d",
        name: "ctl-d",
        prompt: "quick-d",
      });
      const mcpCloseResponses = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2024-11-05" },
          },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "close_worker",
              arguments: { worker_id: wConvD.worker_id, conversation_id: "conv-ctl-d" },
            },
          },
        ],
        { TELRA_RUNTIME_DIR: runtimeDir },
      );
      const mcpCloseRes = mcpCloseResponses.find((r) => r.id === 2)?.result as
        | { structuredContent?: { worker_id?: string; status?: string } }
        | undefined;
      assert.deepEqual(mcpCloseRes?.structuredContent, {
        worker_id: wConvD.worker_id,
        status: "closed",
      });
    } finally {
      await close();
    }
  });

  it("an explicit empty --conversation-id lists and closes only unscoped workers", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const { wConvA, wConvB } = await spawnScopedPair(daemon.manager);

      const wUnscoped = await daemon.manager.spawnWorker({
        name: "unscoped-close",
        prompt: "quick-unscoped",
      });
      const listEmptyConv = await runCtl(runtimeDir, ["list", "--conversation-id", ""], {
        ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-a",
      });
      assert.equal(listEmptyConv.code, 0, `telra-ctl list empty failed: ${listEmptyConv.stderr}`);
      const listEmptyJson = JSON.parse(listEmptyConv.stdout) as {
        workers: Array<{ worker_id: string }>;
      };
      assert.ok(listEmptyJson.workers.some((w) => w.worker_id === wUnscoped.worker_id));
      assert.ok(!listEmptyJson.workers.some((w) => w.worker_id === wConvA.worker_id));
      assert.ok(!listEmptyJson.workers.some((w) => w.worker_id === wConvB.worker_id));

      const explicitEmptyConvClose = await runCtl(
        runtimeDir,
        ["close", wUnscoped.worker_id, "--conversation-id", ""],
        { ANTIGRAVITY_CONVERSATION_ID: "conv-ctl-a" },
      );
      assert.equal(
        explicitEmptyConvClose.code,
        0,
        `telra-ctl close explicit empty conv failed: ${explicitEmptyConvClose.stderr}`,
      );
      assert.deepEqual(JSON.parse(explicitEmptyConvClose.stdout), {
        worker_id: wUnscoped.worker_id,
        status: "closed",
      });
    } finally {
      await close();
    }
  });
});
