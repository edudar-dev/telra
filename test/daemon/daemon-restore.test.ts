import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { startDaemon } from "../../src/daemon.ts";
import { resolveStateDir } from "../../src/daemon/file-worker-store.ts";
import { getRuntimeDir } from "../../src/daemon/runtime.ts";
import { MOCK_ACP, runCtl, waitForStatus } from "../helpers/worker-test-utils.ts";

const CONVERSATION = "conv-daemon-restore";

function temporaryDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-w-"));
}

function start(runtimeDir: string, stateDir?: string) {
  return startDaemon({
    runtimeDir,
    stateDir,
    acpCommand: process.execPath,
    acpArgs: [MOCK_ACP],
    sandbox: false,
  });
}

describe("the daemon's saved workers", () => {
  it("restores legacy workers only in Antigravity while both hosts run", async () => {
    const root = temporaryDir();
    const env = {
      TMPDIR: root,
      TEMP: root,
      TMP: root,
      HOME: root,
      USERPROFILE: root,
      TELRA_HOST: "antigravity",
    };
    const legacyRuntime = path.join(root, path.basename(getRuntimeDir({})));
    const legacyState = path.join(root, ".telra");
    const ctl = async (...args: string[]) => {
      const result = await runCtl("", args, env);
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    try {
      const legacy = await start(legacyRuntime, legacyState);
      let id: string;
      try {
        const worker = await legacy.manager.spawnWorker({ prompt: "hello" });
        id = worker.worker_id;
        await waitForStatus(legacy.manager, id, "idle");
      } finally {
        await legacy.close();
      }
      const antigravity = await ctl("status");
      const codex = await ctl("--host", "codex", "status");
      assert.notEqual(antigravity.pid, codex.pid);
      const wrongHost = await runCtl(`${legacyRuntime}-codex`, ["status"], env);
      assert.notEqual(wrongHost.code, 0);
      assert.match(wrongHost.stderr, /codex.*antigravity/i);
      assert.deepEqual(
        (await ctl("list", "--all")).workers.map((w: { worker_id: string }) => w.worker_id),
        [id],
      );
      assert.deepEqual((await ctl("list", "--all", "--host=codex")).workers, []);
      for (const suffix of ["", "-codex"]) {
        assert.ok(fs.existsSync(path.join(legacyRuntime + suffix, "daemon.lock")));
        assert.ok(fs.existsSync(path.join(legacyState + suffix, "state.lock")));
      }
    } finally {
      await runCtl("", ["stop-daemon", "--host", "codex"], env);
      await runCtl("", ["stop-daemon"], env);
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    }
  });

  it("rejects an unknown host even with a runtime override", async () => {
    const root = temporaryDir();
    try {
      const result = await runCtl(root, ["stop-daemon", "--host", "unknown"]);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /unknown host/i);
    } finally {
      fs.rmdirSync(root);
    }
  });

  it("brings workers back after the daemon restarts, in private files", async () => {
    const runtimeDir = temporaryDir();
    try {
      const first = await start(runtimeDir);
      const { worker_id: id } = await first.manager.spawnWorker({
        conversation_id: CONVERSATION,
        prompt: "hello",
      });
      await waitForStatus(first.manager, id, "idle");
      await first.close();

      const second = await start(runtimeDir);
      try {
        assert.equal(second.manager.getWorkerResult(id).final_message, "echo:hello");
        const saved = path.join(runtimeDir, "state", "workers", `${id}.json`);
        if (process.platform !== "win32") assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
        await second.manager.closeWorker(id);
      } finally {
        await second.close();
      }

      const third = await start(runtimeDir);
      try {
        assert.deepEqual(third.manager.listWorkers(), []);
      } finally {
        await third.close();
      }
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("saves in a chosen state directory", async () => {
    const runtimeDir = temporaryDir();
    const stateDir = temporaryDir();
    try {
      const daemon = await start(runtimeDir, stateDir);
      const { worker_id: id } = await daemon.manager.spawnWorker({ prompt: "hello" });
      await waitForStatus(daemon.manager, id, "idle");
      await daemon.close();
      assert.ok(fs.existsSync(path.join(stateDir, "workers", `${id}.json`)));
      assert.ok(!fs.existsSync(path.join(runtimeDir, "state")));
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("refuses to share a state directory with a running daemon", async () => {
    const runtimeDir = temporaryDir();
    const otherRuntimeDir = temporaryDir();
    const stateDir = temporaryDir();
    try {
      const first = await start(runtimeDir, stateDir);
      try {
        await assert.rejects(async () => {
          // Closed if it starts after all, so a regression fails instead of hanging.
          await (await start(otherRuntimeDir, stateDir)).close();
        }, /state directory .* in use/);
      } finally {
        await first.close();
      }
      await (await start(otherRuntimeDir, stateDir)).close();
    } finally {
      for (const dir of [runtimeDir, otherRuntimeDir, stateDir]) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("keeps state out of the temporary folder for the default runtime directory", () => {
    const env = { TELRA_STATE_DIR: "" };
    const custom = temporaryDir();
    fs.rmdirSync(custom);
    assert.equal(resolveStateDir(custom, env), path.join(custom, "state"));
    assert.equal(resolveStateDir(getRuntimeDir(), env), path.join(os.homedir(), ".telra"));
    assert.equal(resolveStateDir(custom, { TELRA_STATE_DIR: "/elsewhere" }), "/elsewhere");
    const codex = { TELRA_HOST: "codex", TELRA_RUNTIME_DIR: custom };
    assert.equal(getRuntimeDir(codex), custom);
    assert.equal(resolveStateDir(custom, codex), path.join(custom, "state"));
    assert.equal(
      resolveStateDir(custom, { ...codex, TELRA_STATE_DIR: "/elsewhere" }),
      "/elsewhere",
    );
  });
});
