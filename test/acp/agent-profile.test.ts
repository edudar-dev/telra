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

it("restores legacy Codex modes as read-only before a follow-up", async (t) => {
  process.env.TELRA_HOST = "codex";
  t.after(() => {
    delete process.env.TELRA_HOST;
  });
  const store = new MemoryWorkerStore();
  const before = createManager({ store });
  const legacy = new Map<string, string>();
  for (const mode of ["auto", "full-access"]) {
    const { worker_id: id } = await before.spawnWorker({ prompt: mode });
    await waitForStatus(before, id, "idle");
    legacy.set(id, mode);
  }
  await before.shutdown();
  for (const [id, mode] of legacy) {
    const saved = store.workers.get(id);
    assert.ok(saved);
    saved.mode = mode;
  }
  const manager = createManager({ store });
  t.after(() => manager.shutdown());
  await manager.start();
  for (const [workerId, mode] of legacy) {
    await manager.followUpWorker(workerId, "again");
    await waitForStatus(manager, workerId, "idle");
    const result = manager.getWorkerResult(workerId);
    assert.equal(result.mode, "read-only");
    assert.ok(result.warnings.some((warning) => warning.includes(mode)));
    assert.equal(result.error, undefined);
  }
});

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

it("injects a Codex steer without creating a second prompt", async (t) => {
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
        turn = id;
      } else if (method === "_session/steering") {
        reply(id, {outcome:"injected"});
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

it("keeps cancelled and failed Codex output out of main regardless of steer reply order", async (t) => {
  process.env.TELRA_HOST = "codex";
  t.after(() => {
    delete process.env.TELRA_HOST;
  });
  const script = `
    const lines = require("node:readline").createInterface({input: process.stdin});
    let turn;
    const send = msg => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
    lines.on("line", line => {
      const {id, method, params} = JSON.parse(line);
      if (method === "session/prompt") {
        turn = id;
        const update = {sessionUpdate:"agent_message_chunk", content:{type:"text", text:"@main partial"}};
        send({method:"session/update", params:{sessionId:"s", update}});
      } else if (method === "_session/steering") {
        const ack = {id, result:{outcome:"injected"}};
        const failure = params.prompt[0].text === "failed";
        const end = failure ? {id:turn, error:{code:-32603,message:"failed"}} :
          {id:turn,result:{stopReason:"cancelled"}};
        if (params.prompt[0].text === "early") { send(ack); send(end); }
        else { send(end); send(ack); }
      } else send({id, result:{sessionId:"s"}});
    });
  `;
  const manager = createManager({ acpArgs: ["-e", script] });
  t.after(() => manager.shutdown());
  for (const order of ["early", "late", "failed"]) {
    const { worker_id: id } = await manager.spawnWorker({ prompt: "first" });
    await manager.steerWorker(id, order);
    await waitForStatus(manager, id, order === "failed" ? "error" : "idle");
    assert.deepEqual(manager.getMainMessages(), []);
  }
});

it("keeps answers distinct when two Codex steers reach an idle session", async (t) => {
  process.env.TELRA_HOST = "codex";
  t.after(() => {
    delete process.env.TELRA_HOST;
  });
  const script = `
    const lines = require("node:readline").createInterface({input: process.stdin});
    let first;
    let steering = 0;
    const send = msg => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
    lines.on("line", line => {
      const {id, method, params} = JSON.parse(line);
      if (method === "session/prompt") {
        const update = {sessionUpdate:"agent_message_chunk", content:{type:"text", text:params.prompt[0].text}};
        send({method:"session/update", params:{sessionId:"s", update}});
        if (!first) first = id;
        else send({id, result:{stopReason:"end_turn"}});
      } else if (method === "_session/steering") {
        if (!steering++) send({id:first, result:{stopReason:"end_turn"}});
        send({id, result:{outcome:"promptRequired"}});
      } else send({id, result:{sessionId:"s"}});
    });
  `;
  const manager = createManager({ acpArgs: ["-e", script] });
  t.after(() => manager.shutdown());
  const { worker_id: id } = await manager.spawnWorker({ prompt: "@main first" });
  const states: string[] = [];
  manager.on("worker_status", (_, state) => states.push(state));
  await Promise.all([manager.steerWorker(id, "second"), manager.steerWorker(id, "third")]);
  await waitForStatus(manager, id, "idle");
  assert.deepEqual(
    states.filter((state) => state === "idle"),
    ["idle"],
  );
  assert.equal(manager.getWorkerResult(id).final_message, "third");
  assert.equal(
    manager.getWorkerResult(id, undefined, undefined, true).final_message,
    "@main first\n\nsecond\n\nthird",
  );
  assert.deepEqual(
    manager.getMainMessages().map((m) => m.body),
    ["@main first"],
  );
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
      mode: "workspace-write",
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
  assert.deepEqual(args, []);
});

it("explains missing Codex prerequisites before starting a session", async (t) => {
  process.env.TELRA_HOST = "codex";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-codex-"));
  t.after(() => {
    delete process.env.TELRA_HOST;
    // Windows can briefly hold the batch file open after the child exits.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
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
  const adapter = path.join(dir, windows ? "codex-acp.cmd" : "codex-acp");
  const reply = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: { agentInfo: { name: "@zed-industries/codex-acp", version: "0.16.0" } },
  });
  // Keep stdin open until the initialize request arrives, even on a fast runner.
  const script = windows
    ? `@set /p request=\r\n@echo ${reply}\r\n`
    : `#!/bin/sh\nread -r request\necho '${reply}'\n`;
  fs.writeFileSync(adapter, script, {
    mode: 0o700,
  });
  const incompatible = new AcpClient({ env });
  t.after(() => incompatible.close());
  await assert.rejects(incompatible.ensureStarted(), /@agentclientprotocol\/codex-acp@2.18.0/);
});

it("keeps the Codex home but strips host bindings and Telra state from workers", (t) => {
  process.env.TELRA_HOST = "codex";
  t.after(() => {
    delete process.env.TELRA_HOST;
  });
  assert.deepEqual(
    agentEnvironment({
      CODEX_HOME: "home",
      CODEX_PATH: "other",
      CODEX_CONFIG: "{}",
      CODEX_THREAD_ID: "thread",
      CODEX_MCP_PARENT_BINDING: "binding",
      CODEX_APP_TOOLS_PIPE_PATH: "pipe",
      TELRA_RUNTIME_DIR: "runtime",
      TELRA_STATE_DIR: "state",
    }),
    {
      CODEX_HOME: "home",
      CODEX_PATH: "codex",
      INITIAL_AGENT_MODE: "read-only",
      CODEX_CONFIG: JSON.stringify({ features: { plugins: false, multi_agent: false } }),
    },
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
    { value: "workspace-write", name: "Workspace access" },
    { value: "agent", name: "Auto review" },
    { value: "agent-full-access", name: "Full access" },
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
  assert.deepEqual(
    modes.map(({ value }) => getModePermissiveness(value)),
    [0, 1, 2, 3],
  );
  assert.equal(getModePermissiveness("auto"), 0);
});
