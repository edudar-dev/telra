import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AcpClient } from "../../src/acp/acp-client.ts";
import { AcpTimeoutError } from "../../src/acp/acp-messages.ts";

describe("AcpClient request timeouts and cancellation", () => {
  it("times out session/new with AcpTimeoutError and drops late responses", async () => {
    const script = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "late-sess" } }) + "\\n");
    }, 300);
  }
});
`;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", script],
      requestTimeoutMs: 2_000,
    });
    try {
      await client.ensureStarted();
      await assert.rejects(
        () => client.newSession({ cwd: process.cwd() }, { timeoutMs: 100 }),
        (err: unknown) =>
          err instanceof AcpTimeoutError &&
          err.code === "ACP_TIMEOUT" &&
          err.message === "ACP request timed out after 100ms: session/new",
      );
      await new Promise((resolve) => setTimeout(resolve, 350));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await client.close();
    }
  });

  it("aborts session/new when AbortSignal fires and ignores late responses", async () => {
    const script = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "aborted-sess" } }) + "\\n");
    }, 300);
  }
});
`;
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", script],
      requestTimeoutMs: 2_000,
    });
    try {
      await client.ensureStarted();
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error("caller gave up")), 80);
      await assert.rejects(
        () => client.newSession({ cwd: process.cwd() }, { signal: ac.signal }),
        /caller gave up/,
      );
      clearTimeout(timer);
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      await client.close();
    }
  });

  it("terminates a hung process when initialize times out so a restart succeeds", async () => {
    const script = `
const fs = require("node:fs");
const readline = require("node:readline");
const countFile = process.argv[1];
const count = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) + 1 : 1;
fs.writeFileSync(countFile, String(count));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize" && count >= 2) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  }
});
`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-init-timeout-"));
    const countFile = path.join(tmpDir, "count");
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", script, countFile],
      requestTimeoutMs: 500,
    });
    try {
      await assert.rejects(
        () => client.ensureStarted(),
        (err: unknown) =>
          err instanceof AcpTimeoutError &&
          err.message === "ACP request timed out after 500ms: initialize",
      );
      assert.equal(client.isAlive, false);
      await client.ensureStarted();
      assert.equal(client.isAlive, true);
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not apply requestTimeoutMs to session/prompt", async () => {
    const script = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }, 650);
  }
});
`;
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", script],
      requestTimeoutMs: 500,
    });
    try {
      await client.ensureStarted();
      const { sessionId } = await client.newSession({ cwd: process.cwd() });
      const res = await client.prompt({ sessionId, text: "long turn" });
      assert.equal(res.stopReason, "end_turn");
    } finally {
      await client.close();
    }
  });

  it("does not invoke onExit for a stale process exiting after initialize timeout and restart", async () => {
    const script = `
const fs = require("node:fs");
const readline = require("node:readline");
const [markerFile, pidFile] = process.argv.slice(1);
let isFirst = false;
try {
  fs.closeSync(fs.openSync(markerFile, "wx"));
  isFirst = true;
} catch (err) {
  if (!err || err.code !== "EEXIST") throw err;
}
if (isFirst) {
  fs.writeFileSync(pidFile, String(process.pid));
  process.on("SIGTERM", () => {
    setTimeout(() => process.exit(0), 250);
  });
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize" && !isFirst) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  }
});
`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-stale-exit-"));
    const markerFile = path.join(tmpDir, "first-started");
    const pidFile = path.join(tmpDir, "first-pid");
    const exitCalls: Array<{ code: number | null; signal: NodeJS.Signals | null }> = [];
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", script, markerFile, pidFile],
      requestTimeoutMs: 1_500,
      onExit: (code, signal) => {
        exitCalls.push({ code, signal });
      },
    });
    try {
      await assert.rejects(() => client.ensureStarted(), AcpTimeoutError);
      const stalePid = Number(fs.readFileSync(pidFile, "utf8"));
      assert.ok(stalePid > 0, "expected stale process to record its pid before timing out");
      // Restart immediately while proc1 is still delaying its SIGTERM exit.
      await client.ensureStarted();
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          process.kill(stalePid, 0);
        } catch {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.throws(() => process.kill(stalePid, 0));
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(exitCalls, []);
      assert.equal(client.isAlive, true);
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("coalesces concurrent ensureStarted() calls into a single initialize request", async () => {
    const script = `
const readline = require("node:readline");
let initCount = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    initCount += 1;
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    }, 150);
  } else if (msg.method === "test/count") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { initCount } }) + "\\n");
  }
});
`;
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", script],
      requestTimeoutMs: 2_000,
    });
    try {
      await Promise.all([client.ensureStarted(), client.ensureStarted(), client.ensureStarted()]);
      const countRes = await client.request<{ initCount: number }>("test/count");
      assert.equal(countRes.initCount, 1);
    } finally {
      await client.close();
    }
  });

  it("ignores non-finite timeoutMs instead of overflowing setTimeout to 1ms", async () => {
    const script = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "inf-ok" } }) + "\\n");
    }, 80);
  }
});
`;
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", script],
      requestTimeoutMs: 2_000,
    });
    try {
      await client.ensureStarted();
      const res = await client.newSession(
        { cwd: process.cwd() },
        { timeoutMs: Number.POSITIVE_INFINITY },
      );
      assert.equal(res.sessionId, "inf-ok");
    } finally {
      await client.close();
    }
  });
});
