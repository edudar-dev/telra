import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { DemoScenario } from "../../scripts/demo/demo-acp-server.ts";
import { createManager } from "../helpers/worker-test-utils.ts";

const DEMO_ACP = fileURLToPath(new URL("../../scripts/demo/demo-acp-server.ts", import.meta.url));
const MESSAGE_TIMEOUT_SEC = 3;

describe("demo ACP server", () => {
  it("posts a scenario's message to main through the session's telra_bus", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-demo-bus-"));
    const scenariosFile = path.join(dir, "scenarios.json");
    const scenario: DemoScenario = {
      behavior: "idle",
      thought: "Reporting",
      tools: [],
      chunks: [],
      postMainMessage: "demo report",
    };
    fs.writeFileSync(scenariosFile, JSON.stringify({ report: scenario }));
    const manager = createManager({
      acpArgs: [DEMO_ACP],
      acpEnv: { ...process.env, TELRA_DEMO_SCENARIOS_FILE: scenariosFile },
    });
    try {
      await manager.spawnWorker({ prompt: "report" });
      const waited = await manager.waitForEvent({
        mode: "until_message",
        timeoutSec: MESSAGE_TIMEOUT_SEC,
      });
      assert.equal(waited.reason, "main_message");
    } finally {
      await manager.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
