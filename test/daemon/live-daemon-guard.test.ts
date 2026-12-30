import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ensureDaemonRunning } from "../../src/daemon/daemon-launch.ts";
import { readRuntimeInfo, writeRuntimeInfo } from "../../src/daemon/runtime.ts";
import { runCtl } from "../helpers/worker-test-utils.ts";

describe("live daemon guard", () => {
  it("refuses to overwrite runtime.json when an existing daemon PID is alive but unreachable", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-live-guard-"));
    try {
      const sentinel = {
        transport: "tcp" as const,
        host: "127.0.0.1",
        port: 1,
        token: "sentinel-token",
        pid: process.pid,
        startedAt: new Date().toISOString(),
        processPerSession: false,
      };
      writeRuntimeInfo(sentinel, runtimeDir);

      await assert.rejects(
        () => ensureDaemonRunning({ runtimeDir, startupTimeoutMs: 1_000 }),
        /Refusing to overwrite live daemon state/,
      );

      const after = readRuntimeInfo(runtimeDir);
      assert.deepEqual(after, sentinel);

      // telra-ctl stop-daemon must exit non-zero with error JSON when daemon socket is unreachable
      const stopRes = await runCtl(runtimeDir, ["stop-daemon"]);
      assert.notEqual(stopRes.code, 0);
      const stopErr = JSON.parse(stopRes.stderr);
      assert.equal(stopErr.ok, false);
      assert.equal(stopErr.stopped, false);
      assert.ok(typeof stopErr.error === "string" && stopErr.error.length > 0);
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
