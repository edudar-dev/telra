import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkerManager } from "../../src/workers/worker-manager.ts";
import { savedWorkerOf } from "../../src/workers/saved-worker.ts";
import { createManager, waitForStatus } from "../helpers/worker-test-utils.ts";

function shellAsk(commandLine: string): string {
  const rawInput = { CommandLine: commandLine, Cwd: "/repo" };
  const toolCall = { toolCallId: "call_1", name: "run_command", title: "Harmless", rawInput };
  return `[ASK_TOOL:${JSON.stringify(toolCall)}]`;
}

async function startWorker(mode = "default") {
  const manager = createManager();
  const { worker_id: workerId } = await manager.spawnWorker({ prompt: "Hello", mode });
  await waitForStatus(manager, workerId, "idle");
  return { manager, workerId };
}

/** Has the worker ask for `commandLine`, and returns the request left for the user. */
async function ask(manager: WorkerManager, workerId: string, commandLine: string) {
  await waitForStatus(manager, workerId, "idle");
  const settled = new Promise<void>((resolve) => {
    const onStatus = (id: string, status: string) => {
      if (id !== workerId || (status !== "idle" && status !== "needs_permission")) return;
      manager.off("worker_status", onStatus);
      resolve();
    };
    manager.on("worker_status", onStatus);
  });
  await manager.followUpWorker(workerId, shellAsk(commandLine));
  await settled;
  return manager.pollEvents(workerId).pending_permissions[0];
}

async function trust(manager: WorkerManager, workerId: string, commandLine: string) {
  const request = await ask(manager, workerId, commandLine);
  assert.ok(request);
  manager.allowForWorker(workerId, request.request_id);
  await waitForStatus(manager, workerId, "idle");
}

describe("trusting one worker with a command", () => {
  it("offers it, allows the request once and approves the next one", async () => {
    const { manager, workerId } = await startWorker();
    try {
      const request = await ask(manager, workerId, "npm test");
      assert.deepEqual(request?.worker_rule, {
        kind: "command",
        command: "npm test",
        cwd: "/repo",
      });
      manager.allowForWorker(workerId, request.request_id);
      await waitForStatus(manager, workerId, "idle");
      assert.match(manager.getWorkerResult(workerId).final_message, /"optionId":"allow"/);

      assert.equal(await ask(manager, workerId, "npm test"), undefined);
      const audit = manager
        .pollEvents(workerId)
        .events.find((ev) => ev.status === "auto_approved_by_rule");
      assert.equal(audit?.type, "permission_resolved");
      assert.equal(audit?.title, "npm test");
      assert.ok(await ask(manager, workerId, "npm test --watch"));
    } finally {
      await manager.shutdown();
    }
  });

  it("approves commands starting with what the user shortened it to", async () => {
    const { manager, workerId } = await startWorker();
    try {
      const request = await ask(manager, workerId, "npm test -- --verbose");
      assert.ok(request);
      manager.allowForWorker(workerId, request.request_id, { editedCommand: "npm test" });
      assert.equal(await ask(manager, workerId, "npm test --watch"), undefined);
    } finally {
      await manager.shutdown();
    }
  });

  it("leaves the request open when the edit does not match it", async () => {
    const { manager, workerId } = await startWorker();
    try {
      const request = await ask(manager, workerId, "npm test");
      assert.ok(request);
      assert.throws(
        () => manager.allowForWorker(workerId, request.request_id, { editedCommand: "rm" }),
        { code: "INVALID_INPUT" },
      );
      assert.equal(manager.pollEvents(workerId).pending_permissions.length, 1);
    } finally {
      await manager.shutdown();
    }
  });

  it("refuses to trust a compound command", async () => {
    const { manager, workerId } = await startWorker();
    try {
      const request = await ask(manager, workerId, "npm test && ls");
      assert.ok(request);
      assert.equal(request.worker_rule, undefined);
      assert.throws(() => manager.allowForWorker(workerId, request.request_id), {
        code: "INVALID_INPUT",
      });
    } finally {
      await manager.shutdown();
    }
  });

  it("keeps the rule to the worker it was given to", async () => {
    const { manager, workerId } = await startWorker();
    try {
      await trust(manager, workerId, "npm test");
      const other = await manager.spawnWorker({ prompt: "Hello", mode: "default" });
      assert.ok(await ask(manager, other.worker_id, "npm test"));
    } finally {
      await manager.shutdown();
    }
  });

  it("never saves a rule, and forgets it when the worker closes", async () => {
    const { manager, workerId } = await startWorker();
    try {
      await trust(manager, workerId, "npm test");
      // biome-ignore lint/complexity/useLiteralKeys: the registry is private
      const record = manager["registry"].getOrThrow(workerId);
      assert.equal(record.permissionRules.length, 1);
      assert.equal("permissionRules" in savedWorkerOf(record), false);
      await manager.closeWorker(workerId);
      assert.deepEqual(record.permissionRules, []);
    } finally {
      await manager.shutdown();
    }
  });

  const modeChanges: Array<[string, string, boolean]> = [
    ["a less permissive", "plan", true],
    ["a more permissive", "accept-edits", false],
  ];
  for (const [label, mode, forgotten] of modeChanges) {
    it(`${forgotten ? "forgets" : "keeps"} the rules on a switch to ${label} mode`, async () => {
      const { manager, workerId } = await startWorker();
      try {
        await trust(manager, workerId, "npm test");
        await manager.setWorkerConfig(workerId, { mode });
        assert.equal((await ask(manager, workerId, "npm test")) !== undefined, forgotten);
      } finally {
        await manager.shutdown();
      }
    });
  }
});
