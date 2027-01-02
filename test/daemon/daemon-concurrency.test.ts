import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { daemonHttpRequest, probeDaemonHealth } from "../../src/daemon/daemon-client.ts";
import { ensureDaemonRunning } from "../../src/daemon/daemon-launch.ts";
import { startDaemon } from "../../src/daemon.ts";
import { inspectLockFile, readLockFile, tryAcquireFileLock } from "../../src/daemon/file-lock.ts";
import {
  DaemonAlreadyRunningError,
  getDaemonLockPath,
  getDaemonStartLockPath,
  getRuntimeFilePath,
  getSocketPath,
  readRuntimeInfo,
  removeRuntimeInfo,
  writeRuntimeInfo,
} from "../../src/daemon/runtime.ts";

const DAEMON_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../src/daemon.ts",
);

function makeRuntimeDir(prefix = "telra-c-"): string {
  // Keep path short on POSIX so Unix domain socket paths stay under the 100-byte limit.
  const base = process.platform === "win32" ? os.tmpdir() : "/tmp";
  return fs.mkdtempSync(path.join(base, prefix));
}

async function getDeadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const pid = child.pid;
  assert.ok(typeof pid === "number" && pid > 0, "expected child PID");
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return pid;
}

function waitForExit(
  child: ChildProcess,
  timeoutMs = 5_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for pid=${child.pid} to exit`));
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

/** A busy Windows runner can take seconds to get one of these processes started. */
const LOSER_EXIT_TIMEOUT_MS = 20_000;

async function waitForLosers(losers: ChildProcess[], runtimeDir: string) {
  try {
    return await Promise.all(losers.map((c) => waitForExit(c, LOSER_EXIT_TIMEOUT_MS)));
  } catch (cause) {
    // A loser named here took the lock too. One not named was slow, or was itself replaced.
    const holder = readLockFile(getDaemonLockPath(runtimeDir))?.pid;
    const published = readRuntimeInfo(runtimeDir)?.pid;
    throw new Error(`${cause}; daemon.lock pid=${holder}, runtime.json pid=${published}`, {
      cause,
    });
  }
}

async function stopDaemonSafely(runtimeDir: string, children: ChildProcess[] = []): Promise<void> {
  const info = readRuntimeInfo(runtimeDir);
  if (info) {
    try {
      await daemonHttpRequest(info, "POST", "/shutdown", {}, 2_000);
    } catch {
      // Best-effort shutdown.
    }
  }
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        await waitForExit(child, 2_000);
      } catch {
        child.kill("SIGKILL");
        await waitForExit(child, 2_000).catch(() => {});
      }
    }
  }
  if (info && info.pid !== process.pid) {
    try {
      process.kill(info.pid, 0);
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        try {
          process.kill(info.pid, 0);
          await new Promise((r) => setTimeout(r, 30));
        } catch {
          break;
        }
      }
      try {
        process.kill(info.pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    } catch {
      // Already exited.
    }
  }
  fs.rmSync(runtimeDir, { recursive: true, force: true });
}

describe("daemon startup concurrency and locking", () => {
  it("keeps Codex login and workers running after the plugin directory disappears", {
    skip: process.platform === "win32" && "Windows locks the current directory",
  }, async () => {
    const runtimeDir = makeRuntimeDir();
    const plugin = path.join(runtimeDir, "plugin");
    const workspace = path.join(runtimeDir, "workspace");
    const original = process.cwd();
    const { PATH, CODEX_HOME } = process.env;
    try {
      process.env.TELRA_HOST = "codex";
      process.env.PATH = runtimeDir;
      process.env.CODEX_HOME = runtimeDir;
      fs.mkdirSync(plugin);
      fs.writeFileSync(
        path.join(runtimeDir, "codex"),
        `#!${process.execPath}
if (process.argv.slice(2).join(" ") !== "login status" || !process.cwd()) process.exit(1);
`,
        { mode: 0o700 },
      );
      fs.writeFileSync(
        path.join(runtimeDir, "codex-acp"),
        `#!${process.execPath}
import readline from "node:readline";
const agentInfo = { name: "@agentclientprotocol/codex-acp", version: "2.18.0" };
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const result = method === "initialize" ? { agentInfo } :
    method === "session/new" ? { sessionId: params.cwd } : { stopReason: "end_turn" };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
`,
        { mode: 0o700 },
      );
      process.chdir(plugin);
      fs.rmdirSync(plugin);
      const info = await ensureDaemonRunning({ runtimeDir });
      process.chdir(original);
      for (const cwd of [undefined, original]) {
        const result = await daemonHttpRequest<{ session_id: string }>(
          info,
          "POST",
          "/workers/spawn",
          { prompt: "hello", conversation_id: "thread", cwd },
        );
        assert.ok(result.data.session_id, JSON.stringify(result.data));
        assert.equal(result.data.session_id, cwd ?? fs.realpathSync(workspace));
      }
      assert.equal(fs.statSync(workspace).mode & 0o777, 0o700);
    } finally {
      process.chdir(original);
      await stopDaemonSafely(runtimeDir);
      if (PATH === undefined) delete process.env.PATH;
      else process.env.PATH = PATH;
      delete process.env.TELRA_HOST;
      if (CODEX_HOME === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = CODEX_HOME;
    }
  });

  it("refuses a linked Codex workspace", async () => {
    const runtimeDir = makeRuntimeDir();
    process.env.TELRA_HOST = "codex";
    try {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "telra-outside-"));
      try {
        fs.symlinkSync(outside, path.join(runtimeDir, "workspace"), "junction");
        await assert.rejects(ensureDaemonRunning({ runtimeDir }), /workspace/);
      } finally {
        fs.rmdirSync(outside);
      }
    } finally {
      await stopDaemonSafely(runtimeDir);
      delete process.env.TELRA_HOST;
    }
  });

  it("resolves relative Codex roles from the launch directory", async () => {
    const runtimeDir = makeRuntimeDir();
    const original = process.cwd();
    const { TELRA_AGENTS_DIR, PATH } = process.env;
    try {
      process.env.TELRA_HOST = "codex";
      process.env.TELRA_AGENTS_DIR = "roles";
      process.env.PATH = runtimeDir;
      process.chdir(runtimeDir);
      fs.mkdirSync("roles");
      fs.writeFileSync("roles/editor.md", "Edit the prompt.");
      const info = await ensureDaemonRunning({ runtimeDir });
      const result = await daemonHttpRequest(info, "POST", "/workers/spawn", {
        prompt: "hello",
        conversation_id: "thread",
        agent: "editor",
      });
      // The daemon must load the role before checking the deliberately absent CLI.
      assert.match(JSON.stringify(result.data), /install.*Codex CLI/i);
    } finally {
      process.chdir(original);
      await stopDaemonSafely(runtimeDir);
      delete process.env.TELRA_HOST;
      if (PATH === undefined) delete process.env.PATH;
      else process.env.PATH = PATH;
      if (TELRA_AGENTS_DIR === undefined) delete process.env.TELRA_AGENTS_DIR;
      else process.env.TELRA_AGENTS_DIR = TELRA_AGENTS_DIR;
    }
  });

  it("leaves a single daemon when ensureDaemonRunning is called concurrently", async () => {
    const runtimeDir = makeRuntimeDir();
    try {
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          ensureDaemonRunning({ runtimeDir, startupTimeoutMs: 10_000 }),
        ),
      );
      const uniquePids = new Set(results.map((r) => r.pid));
      const uniqueTokens = new Set(results.map((r) => r.token));
      assert.equal(
        uniquePids.size,
        1,
        `expected 1 daemon PID, got ${Array.from(uniquePids).join(",")}`,
      );
      assert.equal(uniqueTokens.size, 1, "expected all callers to receive the same daemon token");

      const winner = results[0];
      assert.ok(winner);
      const health = await probeDaemonHealth(winner);
      assert.equal(health.healthy, true);

      const lockInfo = readLockFile(getDaemonLockPath(runtimeDir));
      assert.equal(lockInfo?.pid, winner.pid);
      assert.equal(fs.existsSync(getDaemonStartLockPath(runtimeDir)), false);

      const logPath = path.join(runtimeDir, "daemon.log");
      const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
      assert.equal(
        logText.includes("already running"),
        false,
        `expected start lock to prevent spawning duplicate daemons, log was:\n${logText}`,
      );
    } finally {
      await stopDaemonSafely(runtimeDir);
    }
  });

  it("lets only one direct daemon process survive when started concurrently", async () => {
    const runtimeDir = makeRuntimeDir();
    const children: ChildProcess[] = [];
    const stderrBuffers: string[] = [];
    try {
      const count = 6;
      for (let i = 0; i < count; i++) {
        const idx = i;
        stderrBuffers.push("");
        const child = spawn(process.execPath, [DAEMON_SCRIPT], {
          stdio: ["ignore", "ignore", "pipe"],
          env: { ...process.env, TELRA_RUNTIME_DIR: runtimeDir },
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          stderrBuffers[idx] = (stderrBuffers[idx] ?? "") + chunk.toString("utf8");
        });
        children.push(child);
      }

      // Wait until runtime.json points to a healthy daemon.
      const deadline = Date.now() + 10_000;
      let healthyInfo = null;
      while (Date.now() < deadline) {
        const info = readRuntimeInfo(runtimeDir);
        if (info && (await probeDaemonHealth(info)).healthy) {
          healthyInfo = info;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(healthyInfo, "expected one daemon to become healthy");

      // Wait for all losing daemons to exit.
      const winnerChild = children.find((c) => c.pid === healthyInfo.pid);
      assert.ok(winnerChild, "healthy daemon PID should match one of the spawned children");

      const losers = children.filter((c) => c.pid !== healthyInfo.pid);
      const loserExits = await waitForLosers(losers, runtimeDir);
      for (const exit of loserExits) {
        assert.equal(
          exit.code,
          0,
          `losing daemon should exit cleanly with code 0, got ${JSON.stringify(exit)}, stderr=${JSON.stringify(stderrBuffers)}`,
        );
      }

      assert.equal(winnerChild.exitCode, null, "winning daemon must remain running");
      const finalInfo = readRuntimeInfo(runtimeDir);
      assert.equal(finalInfo?.pid, healthyInfo.pid);
      assert.equal(finalInfo?.token, healthyInfo.token);
      assert.equal((await probeDaemonHealth(healthyInfo)).healthy, true);
    } finally {
      await stopDaemonSafely(runtimeDir, children);
    }
  });

  it("refuses a second startDaemon on the same runtimeDir without disturbing the winner", async () => {
    const runtimeDir = makeRuntimeDir();
    const daemon = await startDaemon({
      runtimeDir,
      transport: "unix",
      sandbox: false,
      enableLoopbackMcp: false,
    });
    try {
      await assert.rejects(
        () =>
          startDaemon({
            runtimeDir,
            transport: "unix",
            sandbox: false,
            enableLoopbackMcp: false,
          }),
        (err: unknown) => err instanceof DaemonAlreadyRunningError,
      );

      assert.equal((await probeDaemonHealth(daemon.info)).healthy, true);
      assert.equal(readRuntimeInfo(runtimeDir)?.token, daemon.info.token);

      await daemon.close();
      assert.equal(fs.existsSync(getSocketPath(runtimeDir)), false);
      assert.equal(fs.existsSync(getDaemonLockPath(runtimeDir)), false);
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("never unlinks the socket of a live daemon even when daemon.lock is missing", {
    skip: process.platform === "win32",
  }, async () => {
    const runtimeDir = makeRuntimeDir();
    const socketPath = getSocketPath(runtimeDir);
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.end("alive");
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
    const beforeInode = fs.statSync(socketPath).ino;
    try {
      await assert.rejects(
        () =>
          startDaemon({
            runtimeDir,
            transport: "unix",
            sandbox: false,
            enableLoopbackMcp: false,
          }),
        (err: unknown) =>
          err instanceof DaemonAlreadyRunningError && err.existingPid !== process.pid,
      );

      assert.equal(fs.existsSync(socketPath), true);
      assert.equal(fs.statSync(socketPath).ino, beforeInode);
      const reply = await new Promise<string>((resolve, reject) => {
        const client = net.createConnection(socketPath);
        const chunks: Buffer[] = [];
        client.on("data", (chunk: Buffer) => chunks.push(chunk));
        client.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        client.once("error", reject);
      });
      assert.equal(reply, "alive");
      assert.equal(fs.existsSync(getDaemonLockPath(runtimeDir)), false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("recovers from stale locks left by crashed starts and dead sockets", async () => {
    const runtimeDir = makeRuntimeDir();
    const children: ChildProcess[] = [];
    try {
      const deadPid = await getDeadPid();
      const staleLock = JSON.stringify({
        pid: deadPid,
        token: "stale-token",
        createdAt: new Date(Date.now() - 10_000).toISOString(),
      });
      fs.writeFileSync(getDaemonLockPath(runtimeDir), staleLock, { mode: 0o600 });
      fs.writeFileSync(getDaemonStartLockPath(runtimeDir), staleLock, { mode: 0o600 });

      if (process.platform !== "win32") {
        // Spawn a child that listens on d.sock, then SIGKILL it so the dead socket file remains.
        const socketPath = getSocketPath(runtimeDir);
        const holder = spawn(
          process.execPath,
          [
            "-e",
            `const net = require("node:net"); const s = net.createServer(); s.listen(${JSON.stringify(socketPath)}, () => console.log("READY"));`,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        await new Promise<void>((resolve, reject) => {
          holder.stdout?.once("data", () => resolve());
          holder.once("exit", (code) => reject(new Error(`holder exited early: ${code}`)));
        });
        holder.kill("SIGKILL");
        await waitForExit(holder, 2_000);
        assert.equal(fs.existsSync(socketPath), true);
      }

      // Concurrent direct starts against the stale lock and dead socket: exactly one survives.
      for (let i = 0; i < 4; i++) {
        const child = spawn(process.execPath, [DAEMON_SCRIPT], {
          stdio: ["ignore", "ignore", "pipe"],
          env: { ...process.env, TELRA_RUNTIME_DIR: runtimeDir },
        });
        children.push(child);
      }

      const deadline = Date.now() + 10_000;
      let healthyInfo = null;
      while (Date.now() < deadline) {
        const info = readRuntimeInfo(runtimeDir);
        if (info && (await probeDaemonHealth(info)).healthy) {
          healthyInfo = info;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(healthyInfo, "expected daemon to recover from stale locks and dead socket");

      const losers = children.filter((c) => c.pid !== healthyInfo.pid);
      const loserExits = await waitForLosers(losers, runtimeDir);
      for (const exit of loserExits) {
        assert.equal(exit.code, 0);
      }

      // Verify ensureDaemonRunning attaches to the healthy daemon that survived.
      const attached = await ensureDaemonRunning({ runtimeDir, startupTimeoutMs: 5_000 });
      assert.equal(attached.pid, healthyInfo.pid);
      assert.equal(attached.token, healthyInfo.token);
    } finally {
      await stopDaemonSafely(runtimeDir, children);
    }
  });

  it("recovers ensureDaemonRunning from stale start and daemon locks", async () => {
    const runtimeDir = makeRuntimeDir();
    try {
      const deadPid = await getDeadPid();
      const staleLock = JSON.stringify({
        pid: deadPid,
        token: "stale-token",
        createdAt: new Date(Date.now() - 10_000).toISOString(),
      });
      fs.writeFileSync(getDaemonLockPath(runtimeDir), staleLock, { mode: 0o600 });
      fs.writeFileSync(getDaemonStartLockPath(runtimeDir), staleLock, { mode: 0o600 });

      const info = await ensureDaemonRunning({ runtimeDir, startupTimeoutMs: 10_000 });
      assert.equal((await probeDaemonHealth(info)).healthy, true);
      assert.equal(readLockFile(getDaemonLockPath(runtimeDir))?.pid, info.pid);
      assert.equal(fs.existsSync(getDaemonStartLockPath(runtimeDir)), false);
      const guards = fs.readdirSync(runtimeDir).filter((name) => name.includes(".reclaim"));
      assert.deepEqual(guards, []);
    } finally {
      await stopDaemonSafely(runtimeDir);
    }
  });

  it("reclaims aged empty lock files without stealing fresh ones", () => {
    const runtimeDir = makeRuntimeDir();
    try {
      const lockPath = getDaemonLockPath(runtimeDir);
      assert.equal(inspectLockFile(lockPath), "missing");
      fs.writeFileSync(lockPath, "", { mode: 0o600 });

      // Fresh empty lock may still be written by its creator.
      assert.equal(inspectLockFile(lockPath), "live");
      assert.equal(tryAcquireFileLock(lockPath), null);

      // Once aged past the grace period, it is reclaimed cleanly.
      const oldTime = new Date(Date.now() - 5_000);
      fs.utimesSync(lockPath, oldTime, oldTime);
      assert.equal(inspectLockFile(lockPath), "stale");
      const acquired = tryAcquireFileLock(lockPath);
      assert.ok(acquired, "expected aged empty lock to be reclaimed");
      acquired.release();
      assert.equal(inspectLockFile(lockPath), "missing");
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("does not remove runtime.json owned by another token", () => {
    const runtimeDir = makeRuntimeDir();
    try {
      writeRuntimeInfo(
        {
          transport: "tcp",
          host: "127.0.0.1",
          port: 12345,
          token: "owner-token",
          pid: process.pid,
          startedAt: new Date().toISOString(),
          processPerSession: false,
        },
        runtimeDir,
      );
      removeRuntimeInfo(runtimeDir, "other-token");
      assert.equal(readRuntimeInfo(runtimeDir)?.token, "owner-token");

      removeRuntimeInfo(runtimeDir, "owner-token");
      assert.equal(readRuntimeInfo(runtimeDir), null);

      // Unparseable runtime.json is preserved when expectedToken does not match.
      const runtimeFile = getRuntimeFilePath(runtimeDir);
      fs.writeFileSync(runtimeFile, "{not-json", { mode: 0o600 });
      removeRuntimeInfo(runtimeDir, "owner-token");
      assert.equal(fs.existsSync(runtimeFile), true);
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
