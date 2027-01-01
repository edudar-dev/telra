import assert from "node:assert/strict";
import { it } from "node:test";
import { agentProfile } from "../../src/acp/agent-profile.ts";

it("launches sandboxed sessions by default and honors explicit launch overrides", () => {
  assert.deepEqual(agentProfile.command("antigravity", {}, {}), {
    command: "agy",
    args: ["acp", "--sandbox"],
  });
  const env = { AGY_ACP_BIN: "/custom/agy" };
  assert.deepEqual(
    agentProfile.command("antigravity", { sandbox: false, processPerSession: true }, env),
    { command: env.AGY_ACP_BIN, args: ["acp", "--process-per-session"] },
  );
  const options = { command: "mock", args: [] };
  assert.deepEqual(agentProfile.command("antigravity", options, env), options);
});

it("does not start another host's agent when no profile is available", () => {
  assert.throws(() => agentProfile.command("codex", {}, {}), /profile.*codex/i);
});
