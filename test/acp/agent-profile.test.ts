import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { AcpClient } from "../../src/acp/acp-client.ts";
import { agentProfile } from "../../src/acp/agent-profile.ts";
import { agentEnvironment } from "../../src/acp/agent-process.ts";
import { readChoices } from "../../src/acp/session-choices.ts";
import { getModePermissiveness } from "../../src/workers/worker-limits.ts";
import { createManager, waitForStatus } from "../helpers/worker-test-utils.ts";
import { once } from "node:events";
import { MemoryWorkerStore } from "../helpers/memory-worker-store.ts";

it("releases a Codex session acquired while its restored worker closes", async (t) => {
  process.env.TELRA_HOST = "codex";
  t.after(() => {
    delete process.env.TELRA_HOST;
  });
  const store = new MemoryWorkerStore();
  const before = createManager({ store });
  const worker = await before.spawnWorker({ prompt: "first" });
  await before.shutdown();
  const manager = createManager({ store });
  t.after(() => manager.shutdown());
  await manager.start();
  const closed = t.mock.method(AcpClient.prototype, "closeSession");
  t.mock.method(AcpClient.prototype, "resumeSession", async () => {
    await manager.closeWorker(worker.worker_id);
    return {};
  });
  await assert.rejects(manager.setWorkerConfig(worker.worker_id, { model: "next" }), /closed/i);
  assert.deepEqual(
    closed.mock.calls.map((c) => c.arguments[0]),
    [worker.session_id],
  );
});

it("releases a child session returned after the parent closes", async (t) => {
  process.env.TELRA_HOST = "codex";
  t.after(() => {
    delete process.env.TELRA_HOST;
  });
  const manager = createManager();
  t.after(() => manager.shutdown());
  const parent = await manager.spawnWorker({ prompt: "parent" });
  const closed = t.mock.method(AcpClient.prototype, "closeSession");
  const newSession = t.mock.method(AcpClient.prototype, "newSession", async () => {
    await manager.closeWorker(parent.worker_id);
    return { sessionId: "child" };
  });
  await assert.rejects(
    manager.spawnWorker({ prompt: "child", parent_worker_id: parent.worker_id }),
    /Parent worker was closed/,
  );
  assert.deepEqual(
    closed.mock.calls.map((c) => c.arguments[0]),
    [parent.session_id, "child"],
  );
  newSession.mock.restore();
  const controller = new AbortController();
  t.mock.method(AcpClient.prototype, "newSession", async () => {
    controller.abort();
    return { sessionId: "late" };
  });
  await assert.rejects(manager.spawnWorker({ prompt: "cancel" }, { signal: controller.signal }));
  assert.equal(closed.mock.calls.at(-1)?.arguments[0], "late");
});

it("keeps a replacement prompt running when the cancelled prompt settles late", async (t) => {
  process.env.TELRA_HOST = "codex";
  t.after(() => {
    delete process.env.TELRA_HOST;
  });
  const script = `
    const lines = require("node:readline").createInterface({input: process.stdin});
    let turn;
    lines.on("line", line => {
      const {id, method} = JSON.parse(line);
      const reply = (id, result) => console.log(JSON.stringify({jsonrpc:"2.0", id, result}));
      if (method === "session/prompt") {
        if (turn) reply(turn, {stopReason:"cancelled"});
        turn = id;
      } else if (method !== "session/cancel") reply(id, {sessionId:"s"});
    });
  `;
  const manager = createManager({ acpArgs: ["-e", script], cancelSettleTimeoutMs: 1 });
  t.after(() => manager.shutdown());
  const { worker_id: id } = await manager.spawnWorker({ prompt: "first" });
  const settled = once(manager, "prompt_settled");
  await manager.interruptWorker(id, "replacement");
  await settled;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(manager.getWorkerResult(id).status, "running");
});

it("settles a Codex steer when only the original prompt receives the turn result", async (t) => {
  process.env.TELRA_HOST = "codex";
  t.after(() => {
    delete process.env.TELRA_HOST;
  });
  const script = `
    const lines = require("node:readline").createInterface({input: process.stdin});
    let turn;
    const reply = (id, result) => console.log(JSON.stringify({jsonrpc:"2.0", id, result}));
    lines.on("line", line => {
      const {id, method, params} = JSON.parse(line);
      if (method === "session/prompt") {
        if (!turn) { turn = id; return; }
        const update = {sessionUpdate:"agent_message_chunk", content:{type:"text", text:params.prompt[0].text}};
        console.log(JSON.stringify({jsonrpc:"2.0", method:"session/update", params:{sessionId:"s", update}}));
        reply(turn, {stopReason:"end_turn"});
      } else reply(id, {sessionId:"s"});
    });
  `;
  const manager = createManager({ acpArgs: ["-e", script] });
  t.after(() => manager.shutdown());
  const { worker_id: id } = await manager.spawnWorker({ prompt: "first" });
  await manager.steerWorker(id, "second");
  await waitForStatus(manager, id, "idle");
  assert.equal(manager.getWorkerResult(id).final_message, "second");
  await manager.closeWorker(id);
  assert.equal(manager.listWorkers().find((w) => w.worker_id === id)?.status, "closed");
});

it("denies a less restricted Codex child before starting another session", async (t) => {
  process.env.TELRA_HOST = "codex";
  t.after(() => {
    delete process.env.TELRA_HOST;
  });
  const manager = createManager();
  t.after(() => manager.shutdown());
  const parent = await manager.spawnWorker({ prompt: "parent", conversation_id: "thread" });
  await waitForStatus(manager, parent.worker_id, "idle");
  assert.equal(manager.getWorkerResult(parent.worker_id).mode, "read-only");
  await assert.rejects(
    manager.spawnWorker({
      prompt: "child",
      parent_worker_id: parent.worker_id,
      mode: "auto",
    }),
    /exceeds parent mode/,
  );
  assert.equal(manager.listWorkers("thread").length, 1);
});

it("launches sandboxed sessions by default and honors explicit launch overrides", () => {
  assert.deepEqual(agentProfile("antigravity").command({}, {}), {
    command: "agy",
    args: ["acp", "--sandbox"],
  });
  const env = { AGY_ACP_BIN: "/custom/agy" };
  assert.deepEqual(
    agentProfile("antigravity").command({ sandbox: false, processPerSession: true }, env),
    { command: env.AGY_ACP_BIN, args: ["acp", "--process-per-session"] },
  );
  const options = { command: "mock", args: [] };
  assert.deepEqual(agentProfile("antigravity").command(options, env), options);
});

it("starts Codex with only client-supplied MCP servers and no plugins", () => {
  const { command, args } = agentProfile("codex").command({}, { AGY_ACP_BIN: "agy" });
  assert.equal(command, "codex-acp");
  assert.ok(args.includes("features.plugins=false"));
  assert.ok(args.includes("features.multi_agent=false"));
});

it("explains missing Codex prerequisites before starting a session", async (t) => {
  process.env.TELRA_HOST = "codex";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-codex-"));
  t.after(() => {
    delete process.env.TELRA_HOST;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const env = { PATH: dir, HOME: dir, CODEX_HOME: dir, ComSpec: process.env.ComSpec };
  const client = new AcpClient({ env, cwd: dir });
  t.after(() => client.close());
  await assert.rejects(client.ensureStarted(), /install.*codex CLI/i);
  const windows = process.platform === "win32";
  const cli = path.join(dir, windows ? "codex.cmd" : "codex");
  const writeCli = (status: number) => {
    const script = windows ? `@exit /b ${status}\r\n` : `#!/bin/sh\nexit ${status}\n`;
    fs.writeFileSync(cli, script, { mode: 0o700 });
  };
  writeCli(1);
  await assert.rejects(client.ensureStarted(), /codex login/i);
  writeCli(0);
  await assert.rejects(client.ensureStarted(), /install.*codex-acp/i);
  const first = client.ensureStarted();
  await client.close();
  const second = client.ensureStarted();
  await Promise.all([
    assert.rejects(first, /ACP client closed/),
    assert.rejects(second, /install.*codex-acp/i),
  ]);
});

it("keeps the Codex home but strips host bindings and Telra state from workers", (t) => {
  process.env.TELRA_HOST = "codex";
  t.after(() => {
    delete process.env.TELRA_HOST;
  });
  assert.deepEqual(
    agentEnvironment({
      CODEX_HOME: "home",
      CODEX_THREAD_ID: "thread",
      CODEX_MCP_PARENT_BINDING: "binding",
      CODEX_APP_TOOLS_PIPE_PATH: "pipe",
      TELRA_RUNTIME_DIR: "runtime",
      TELRA_STATE_DIR: "state",
    }),
    { CODEX_HOME: "home" },
  );
});

it("uses Codex's effort ID and preset labels, and ranks unknown presets as read-only", (t) => {
  process.env.TELRA_HOST = "codex";
  t.after(() => {
    delete process.env.TELRA_HOST;
  });
  const profile = agentProfile();
  assert.equal(profile.configId("thought_level"), "reasoning_effort");
  const modes = [
    { value: "read-only", name: "Read Only" },
    { value: "auto", name: "Default" },
  ];
  const result = readChoices({
    configOptions: [
      { id: "reasoning_effort", type: "select", currentValue: "low", options: [{ value: "low" }] },
      { id: "mode", type: "select", options: modes },
    ],
  });
  assert.equal(result.thoughtLevel, "low");
  assert.deepEqual(result.choices?.mode, modes);
  assert.equal(getModePermissiveness("future"), getModePermissiveness("read-only"));
  assert.ok(Number(getModePermissiveness("auto")) > Number(getModePermissiveness("future")));
});
