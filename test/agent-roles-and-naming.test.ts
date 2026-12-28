import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadAgentRole, stripYamlFrontmatter } from "../src/agent-roles.ts";
import { startDaemon } from "../src/daemon.ts";
import { WorkerError } from "../src/types.ts";
import { createManager, MOCK_ACP, waitForStatus } from "./helpers/worker-test-utils.ts";

describe("agent role loading and frontmatter stripping", () => {
  it("strips leading YAML frontmatter (LF, CRLF, BOM, empty) while preserving markdown rules", () => {
    assert.equal(
      stripYamlFrontmatter("---\nname: reviewer\nmodel: astra\n---\n\n# Reviewer\nCheck code.\n"),
      "# Reviewer\nCheck code.",
    );
    assert.equal(
      stripYamlFrontmatter(
        "\uFEFF---\r\nname: inspector\r\n---\r\nBody line 1\r\n---\r\nBody line 2",
      ),
      "Body line 1\r\n---\r\nBody line 2",
    );
    assert.equal(stripYamlFrontmatter("---\n---\nOnly body"), "Only body");
    assert.equal(
      stripYamlFrontmatter("# Plain Role\n\n---\n\nNo frontmatter here."),
      "# Plain Role\n\n---\n\nNo frontmatter here.",
    );
  });

  it("loads <agent>.md from configured directory and rejects missing or unsafe agent names", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tether-agents-"));
    try {
      fs.writeFileSync(
        path.join(dir, "reviewer.md"),
        "---\nname: reviewer\n---\nYou are a strict code reviewer.\n",
      );

      const loaded = loadAgentRole("reviewer", dir);
      assert.equal(loaded.agent, "reviewer");
      assert.equal(loaded.body, "You are a strict code reviewer.");

      assert.throws(
        () => loadAgentRole("nonexistent", dir),
        (err: unknown) =>
          err instanceof WorkerError && err.code === "AGENT_NOT_FOUND" && err.statusCode === 404,
      );

      assert.throws(
        () => loadAgentRole("../secret", dir),
        (err: unknown) =>
          err instanceof WorkerError && err.code === "INVALID_INPUT" && err.statusCode === 400,
      );

      assert.throws(
        () => loadAgentRole("nested/reviewer", dir),
        (err: unknown) =>
          err instanceof WorkerError && err.code === "INVALID_INPUT" && err.statusCode === 400,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("spawn_worker agent role injection and unique active naming", () => {
  it("prepends stripped agent role body to the initial turn and returns resolved name", async () => {
    const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), "tether-agents-spawn-"));
    fs.writeFileSync(
      path.join(agentsDir, "reviewer.md"),
      "---\nname: reviewer\nthought_level: high\n---\nROLE_HEADER: Review PR carefully.\n",
    );
    const manager = createManager({ agentsDir });
    try {
      const spawned = await manager.spawnWorker({
        conversation_id: "conv-role",
        agent: "reviewer",
        name: "issue-270-reviewer",
        prompt: "Inspect diff",
      });
      assert.equal(spawned.name, "issue-270-reviewer");
      assert.equal(spawned.conversation_id, "conv-role");
      await waitForStatus(manager, spawned.worker_id, "idle");

      const result = manager.getWorkerResult(spawned.worker_id, undefined, "conv-role");
      assert.equal(result.name, "issue-270-reviewer");
      assert.equal(result.final_message, "echo:ROLE_HEADER: Review PR carefully.\n\nInspect diff");
      assert.ok(!result.final_message.includes("thought_level: high"));
    } finally {
      await manager.shutdown();
      fs.rmSync(agentsDir, { recursive: true, force: true });
    }
  });

  it("returns AGENT_NOT_FOUND without opening a session when agent file is missing", async () => {
    const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), "tether-agents-missing-"));
    const manager = createManager({ agentsDir });
    try {
      await assert.rejects(
        () =>
          manager.spawnWorker({
            conversation_id: "conv-missing",
            agent: "does-not-exist",
            prompt: "hello",
          }),
        (err: unknown) =>
          err instanceof WorkerError && err.code === "AGENT_NOT_FOUND" && err.statusCode === 404,
      );
      assert.equal(manager.listWorkers("conv-missing").length, 0);
    } finally {
      await manager.shutdown();
      fs.rmSync(agentsDir, { recursive: true, force: true });
    }
  });

  it("disambiguates active worker names per conversation, defaults name to agent, and reuses closed names", async () => {
    const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), "tether-agents-names-"));
    fs.writeFileSync(
      path.join(agentsDir, "visual-inspector.md"),
      "---\nname: visual-inspector\n---\nInspect screenshots.\n",
    );
    const manager = createManager({ agentsDir });
    try {
      // Same agent with omitted name -> visual-inspector, visual-inspector-2, visual-inspector-3
      const v1 = await manager.spawnWorker({
        conversation_id: "conv-names",
        agent: "visual-inspector",
        prompt: "check 1",
      });
      const v2 = await manager.spawnWorker({
        conversation_id: "conv-names",
        agent: "visual-inspector",
        prompt: "check 2",
      });
      const v3 = await manager.spawnWorker({
        conversation_id: "conv-names",
        name: "Visual-Inspector", // case-insensitive collision
        prompt: "check 3",
      });
      assert.equal(v1.name, "visual-inspector");
      assert.equal(v2.name, "visual-inspector-2");
      assert.equal(v3.name, "Visual-Inspector-3");

      // Different conversation does NOT collide
      const otherConv = await manager.spawnWorker({
        conversation_id: "conv-other",
        agent: "visual-inspector",
        prompt: "check other",
      });
      assert.equal(otherConv.name, "visual-inspector");

      await Promise.all([
        waitForStatus(manager, v1.worker_id, "idle"),
        waitForStatus(manager, v2.worker_id, "idle"),
        waitForStatus(manager, v3.worker_id, "idle"),
        waitForStatus(manager, otherConv.worker_id, "idle"),
      ]);

      // Closing v1 frees the base name "visual-inspector" for reuse
      await manager.closeWorker(v1.worker_id, "conv-names");
      const v4 = await manager.spawnWorker({
        conversation_id: "conv-names",
        agent: "visual-inspector",
        prompt: "check 4",
      });
      assert.equal(v4.name, "visual-inspector");
      await waitForStatus(manager, v4.worker_id, "idle");
    } finally {
      await manager.shutdown();
      fs.rmSync(agentsDir, { recursive: true, force: true });
    }
  });

  it("supports agent role loading and name disambiguation via tether_bus child spawns and startDaemon", async () => {
    const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), "tether-agents-bus-"));
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tether-agents-runtime-"));
    fs.writeFileSync(
      path.join(agentsDir, "visual-inspector.md"),
      "---\nname: visual-inspector\n---\nBUS_ROLE: Check layout.\n",
    );
    const daemon = await startDaemon({
      runtimeDir,
      transport: "unix",
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      enableLoopbackMcp: true,
      agentsDir,
    });
    try {
      const parent = await daemon.manager.spawnWorker({
        conversation_id: "conv-bus-role",
        name: "issue-worker",
        prompt: "ready",
      });
      await waitForStatus(daemon.manager, parent.worker_id, "idle");

      // Spawn child 1 with agent="visual-inspector" via tether_bus
      await daemon.manager.followUpWorker(
        parent.worker_id,
        `[BUS_CALL:spawn_worker:${JSON.stringify({ agent: "visual-inspector", prompt: "shot 1" })}]`,
        false,
        "conv-bus-role",
      );
      await waitForStatus(daemon.manager, parent.worker_id, "idle");
      const rpc1 = JSON.parse(
        daemon.manager
          .getWorkerResult(parent.worker_id, undefined, "conv-bus-role")
          .final_message.split("\n\n")
          .at(-1) ?? "",
      ) as { result?: { structuredContent?: { worker_id: string; name: string } } };
      const child1 = rpc1.result?.structuredContent;
      assert.ok(child1);
      assert.equal(child1.name, "visual-inspector");
      await waitForStatus(daemon.manager, child1.worker_id, "idle");
      assert.equal(
        daemon.manager.getWorkerResult(child1.worker_id, undefined, "conv-bus-role").final_message,
        "echo:BUS_ROLE: Check layout.\n\nshot 1",
      );

      // Spawn child 2 with same agent -> disambiguated to visual-inspector-2
      await daemon.manager.followUpWorker(
        parent.worker_id,
        `[BUS_CALL:spawn_worker:${JSON.stringify({ agent: "visual-inspector", prompt: "shot 2" })}]`,
        false,
        "conv-bus-role",
      );
      await waitForStatus(daemon.manager, parent.worker_id, "idle");
      const rpc2 = JSON.parse(
        daemon.manager
          .getWorkerResult(parent.worker_id, undefined, "conv-bus-role")
          .final_message.split("\n\n")
          .at(-1) ?? "",
      ) as { result?: { structuredContent?: { worker_id: string; name: string } } };
      assert.equal(rpc2.result?.structuredContent?.name, "visual-inspector-2");

      // Missing agent via tether_bus returns structured AGENT_NOT_FOUND error
      await daemon.manager.followUpWorker(
        parent.worker_id,
        `[BUS_CALL:spawn_worker:${JSON.stringify({ agent: "ghost-agent", prompt: "boo" })}]`,
        false,
        "conv-bus-role",
      );
      await waitForStatus(daemon.manager, parent.worker_id, "idle");
      const rpcMissing = JSON.parse(
        daemon.manager
          .getWorkerResult(parent.worker_id, undefined, "conv-bus-role")
          .final_message.split("\n\n")
          .at(-1) ?? "",
      ) as { result?: { isError?: boolean; structuredContent?: { error?: { code?: string } } } };
      assert.equal(rpcMissing.result?.isError, true);
      assert.equal(rpcMissing.result?.structuredContent?.error?.code, "AGENT_NOT_FOUND");
    } finally {
      await daemon.close();
      fs.rmSync(agentsDir, { recursive: true, force: true });
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
