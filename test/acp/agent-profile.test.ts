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
