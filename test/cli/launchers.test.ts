import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

describe("launchers", () => {
  it("works when bin/telra-ctl is invoked through a symlink and bin/telra-hook runs directly", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "telra-launcher-"));
    try {
      const hookBin = path.resolve("bin", "telra-hook");
      const hookPayload = JSON.stringify({
        conversationId: "conv-bin-hook",
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "telra_workers",
            ToolName: "list_workers",
            Arguments: {},
          },
        },
      });
      const hookOut =
        process.platform === "win32"
          ? execFileSync(process.execPath, [hookBin], { input: hookPayload, encoding: "utf8" })
          : execFileSync(hookBin, [], { input: hookPayload, encoding: "utf8" });
      assert.deepEqual(JSON.parse(hookOut), {
        decision: "allow",
        overwrite: { Arguments: { conversation_id: "conv-bin-hook" } },
      });

      const ctlBin = path.resolve("bin", "telra-ctl");
      if (process.platform === "win32") {
        const ctlCmd = path.resolve("bin", "telra-ctl.cmd");
        const runEnv = { ...process.env, TELRA_RUNTIME_DIR: path.join(tmp, "run") };
        const result = spawnSync(
          process.env.ComSpec ?? "cmd.exe",
          ["/d", "/s", "/c", `"${ctlCmd}" status`],
          {
            env: runEnv,
            encoding: "utf8",
            windowsVerbatimArguments: true,
          },
        );
        try {
          assert.equal(result.status, 0, result.stderr || result.error?.message);
          assert.equal((JSON.parse(result.stdout) as { ok?: boolean }).ok, true);
        } finally {
          execFileSync(process.execPath, [ctlBin, "stop-daemon"], {
            env: runEnv,
            encoding: "utf8",
          });
        }
      } else {
        const link = path.join(tmp, "telra-ctl");
        fs.symlinkSync(ctlBin, link);
        const runtimeDir = path.join(tmp, "run");
        try {
          const out = execFileSync(link, ["status"], {
            env: { ...process.env, TELRA_RUNTIME_DIR: runtimeDir },
            encoding: "utf8",
          });
          assert.equal((JSON.parse(out) as { ok?: boolean }).ok, true);
        } finally {
          execFileSync(link, ["stop-daemon"], {
            env: { ...process.env, TELRA_RUNTIME_DIR: runtimeDir },
            encoding: "utf8",
          });
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
    }
  });
});
