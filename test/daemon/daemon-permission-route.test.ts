import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { daemonHttpRequest } from "../../src/daemon/daemon-client.ts";
import { startDaemon } from "../../src/daemon.ts";
import { MOCK_ACP, waitForStatus } from "../helpers/worker-test-utils.ts";

function shellAsk(commandLine: string): string {
  const rawInput = { CommandLine: commandLine, Cwd: "/repo" };
  const toolCall = { toolCallId: "call_1", name: "run_command", rawInput };
  return `[ASK_TOOL:${JSON.stringify(toolCall)}]`;
}

describe("daemon /workers/permission with allow_worker", () => {
  it("trusts the worker with the shortened command", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-permission-"));
    const daemon = await startDaemon({
      runtimeDir,
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      enableLoopbackMcp: true,
      archivePollIntervalMs: 0,
    });
    const { manager } = daemon;
    try {
      const { worker_id } = await manager.spawnWorker({ prompt: "ready", mode: "default" });
      await waitForStatus(manager, worker_id, "idle");
      await manager.followUpWorker(worker_id, shellAsk("npm test -- --verbose"));
      await waitForStatus(manager, worker_id, "needs_permission");
      const [request] = manager.pollEvents(worker_id).pending_permissions;

      const res = await daemonHttpRequest(daemon.info, "POST", "/workers/permission", {
        worker_id,
        request_id: request?.request_id,
        decision: "allow_worker",
        rule_command: "npm test",
      });
      assert.equal(res.status, 200);
      await waitForStatus(manager, worker_id, "idle");

      await manager.followUpWorker(worker_id, shellAsk("npm test --watch"));
      await waitForStatus(manager, worker_id, "idle");
      const events = manager.pollEvents(worker_id).events;
      assert.ok(events.some((ev) => ev.status === "auto_approved_by_rule"));
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
