import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AcpClient } from "../src/acp-client.ts";
import { AcpJsonRpcError, AcpTimeoutError } from "../src/acp-messages.ts";
import { agentEnvironment, resolveSpawnCommand } from "../src/agent-process.ts";
import { pickPermissionOption } from "../src/permission-options.ts";
import { WorkerManager } from "../src/worker-manager.ts";

const PERMISSION_SERVER_SCRIPT = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-1",
      method: "session/request_permission",
      params: { sessionId: "s1" },
    }) + "\\n");
  } else if (msg.id === "perm-1") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { received: msg },
    }) + "\\n");
  } else if (msg.method === "test/exit") {
    process.exit(0);
  }
});
`;

// Answers session/new with the environment the process was started with.
const ENV_REPORT_SERVER_SCRIPT = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  const result = msg.method === "session/new"
    ? { sessionId: "env", env: process.env }
    : { protocolVersion: 1 };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
});
`;

const DAEMON_ONLY_VARIABLES = {
  ANTIGRAVITY_CSRF_TOKEN: "csrf-secret",
  ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5999",
  ANTIGRAVITY_CONVERSATION_ID: "conv-that-started-the-daemon",
};

const USER_VARIABLES = {
  HTTPS_PROXY: "http://proxy.example:8080",
  NO_PROXY: "localhost",
  ANTIGRAVITY_OTHER_SETTING: "kept",
};

async function readAgentEnvironment(env?: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const client = new AcpClient({
    command: process.execPath,
    args: ["-e", ENV_REPORT_SERVER_SCRIPT],
    env,
  });
  try {
    await client.ensureStarted();
    const res = await client.newSession({ cwd: process.cwd() });
    return (res as unknown as { env: NodeJS.ProcessEnv }).env;
  } finally {
    await client.close();
  }
}

function assertOnlyUserVariablesReached(received: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(DAEMON_ONLY_VARIABLES)) {
    assert.equal(received[name], undefined, `${name} reached the agent process`);
  }
  for (const [name, value] of Object.entries(USER_VARIABLES)) {
    assert.equal(received[name], value);
  }
  assert.equal(received.PATH ?? received.Path, process.env.PATH ?? process.env.Path);
}

describe("agent process environment", () => {
  it("starts the agent without the daemon's Antigravity variables", async () => {
    const env = { ...process.env, ...DAEMON_ONLY_VARIABLES, ...USER_VARIABLES };
    const received = await readAgentEnvironment(env);
    assertOnlyUserVariablesReached(received);
    assert.equal(env.ANTIGRAVITY_CSRF_TOKEN, DAEMON_ONLY_VARIABLES.ANTIGRAVITY_CSRF_TOKEN);
  });

  it("removes them from the daemon's own environment when none is given", async () => {
    const added = { ...DAEMON_ONLY_VARIABLES, ...USER_VARIABLES };
    const previous = Object.keys(added).map((name) => [name, process.env[name]] as const);
    Object.assign(process.env, added);
    try {
      assertOnlyUserVariablesReached(await readAgentEnvironment());
      assert.equal(
        process.env.ANTIGRAVITY_CSRF_TOKEN,
        DAEMON_ONLY_VARIABLES.ANTIGRAVITY_CSRF_TOKEN,
      );
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("matches the names regardless of case on Windows only", () => {
    const env = { Antigravity_Csrf_Token: "secret", Path: "C:\\Windows" };
    assert.deepEqual(agentEnvironment(env, "win32"), { Path: "C:\\Windows" });
    assert.deepEqual(agentEnvironment(env, "linux"), env);
  });
});

async function waitForMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25));
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("AcpClient permission responses", () => {
  it("drops resolved permission response silently after close()", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const requestSeen = createDeferred<void>();
    const permission = createDeferred<{
      outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
    }>();

    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", PERMISSION_SERVER_SCRIPT],
      onPermissionRequest: () => {
        requestSeen.resolve();
        return permission.promise;
      },
    });

    try {
      await client.ensureStarted();
      await requestSeen.promise;
      await client.close();

      permission.resolve({ outcome: { outcome: "selected", optionId: "allow_once" } });
      await waitForMicrotasks();

      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await client.close();
    }
  });

  it("drops rejected permission response silently after close()", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const requestSeen = createDeferred<void>();
    const permission = createDeferred<{
      outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
    }>();

    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", PERMISSION_SERVER_SCRIPT],
      onPermissionRequest: () => {
        requestSeen.resolve();
        return permission.promise;
      },
    });

    try {
      await client.ensureStarted();
      await requestSeen.promise;
      await client.close();

      permission.reject(new Error("permission dialog aborted"));
      await waitForMicrotasks();

      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await client.close();
    }
  });

  it("drops resolved and rejected permission responses silently after process exit", async () => {
    for (const mode of ["resolve", "reject"] as const) {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);

      const requestSeen = createDeferred<void>();
      const exited = createDeferred<void>();
      const permission = createDeferred<{
        outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
      }>();

      const client = new AcpClient({
        command: process.execPath,
        args: ["-e", PERMISSION_SERVER_SCRIPT],
        onPermissionRequest: () => {
          requestSeen.resolve();
          return permission.promise;
        },
        onExit: () => {
          exited.resolve();
        },
      });

      try {
        await client.ensureStarted();
        await requestSeen.promise;
        client.notify("test/exit");
        await exited.promise;

        if (mode === "resolve") {
          permission.resolve({ outcome: { outcome: "selected", optionId: "allow_once" } });
        } else {
          permission.reject(new Error("permission dialog aborted after exit"));
        }
        await waitForMicrotasks();

        assert.deepEqual(unhandled, []);
      } finally {
        process.off("unhandledRejection", onUnhandled);
        await client.close();
      }
    }
  });

  it("sends permission response when stdin is writable", async () => {
    const received = createDeferred<Record<string, unknown>>();
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", PERMISSION_SERVER_SCRIPT],
      onPermissionRequest: async () => ({
        outcome: { outcome: "selected", optionId: "allow_once" },
      }),
      onSessionUpdate: (params) => {
        if (params.received && typeof params.received === "object") {
          received.resolve(params.received as Record<string, unknown>);
        }
      },
    });

    try {
      await client.ensureStarted();
      const msg = await received.promise;
      assert.deepEqual(msg, {
        jsonrpc: "2.0",
        id: "perm-1",
        result: { outcome: { outcome: "selected", optionId: "allow_once" } },
      });
    } finally {
      await client.close();
    }
  });

  it("sends JSON-RPC error response when onPermissionRequest rejects while stdin is writable", async () => {
    const received = createDeferred<Record<string, unknown>>();
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", PERMISSION_SERVER_SCRIPT],
      onPermissionRequest: async () => {
        throw new Error("boom");
      },
      onSessionUpdate: (params) => {
        if (params.received && typeof params.received === "object") {
          received.resolve(params.received as Record<string, unknown>);
        }
      },
    });

    try {
      await client.ensureStarted();
      const msg = await received.promise;
      assert.deepEqual(msg, {
        jsonrpc: "2.0",
        id: "perm-1",
        error: { code: -32603, message: "boom" },
      });
    } finally {
      await client.close();
    }
  });

  it("sends cancelled response when onPermissionRequest is omitted and stdin is writable", async () => {
    const received = createDeferred<Record<string, unknown>>();
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", PERMISSION_SERVER_SCRIPT],
      onSessionUpdate: (params) => {
        if (params.received && typeof params.received === "object") {
          received.resolve(params.received as Record<string, unknown>);
        }
      },
    });

    try {
      await client.ensureStarted();
      const msg = await received.promise;
      assert.deepEqual(msg, {
        jsonrpc: "2.0",
        id: "perm-1",
        result: { outcome: { outcome: "cancelled" } },
      });
    } finally {
      await client.close();
    }
  });

  it("drops stale resolved and rejected permission responses after ensureStarted() restarts the process", async () => {
    for (const mode of ["resolve", "reject"] as const) {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);

      const firstRequestSeen = createDeferred<void>();
      const secondRequestSeen = createDeferred<void>();
      const secondReceived = createDeferred<void>();
      const firstExited = createDeferred<void>();
      const firstPermission = createDeferred<{
        outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
      }>();
      const secondPermission = createDeferred<{
        outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
      }>();
      const receivedBySecond: Record<string, unknown>[] = [];
      let callCount = 0;

      const client = new AcpClient({
        command: process.execPath,
        args: ["-e", PERMISSION_SERVER_SCRIPT],
        onPermissionRequest: () => {
          callCount += 1;
          if (callCount === 1) {
            firstRequestSeen.resolve();
            return firstPermission.promise;
          }
          secondRequestSeen.resolve();
          return secondPermission.promise;
        },
        onSessionUpdate: (params) => {
          if (callCount >= 2 && params.received && typeof params.received === "object") {
            receivedBySecond.push(params.received as Record<string, unknown>);
            secondReceived.resolve();
          }
        },
        onExit: () => {
          firstExited.resolve();
        },
      });

      try {
        await client.ensureStarted();
        await firstRequestSeen.promise;

        client.notify("test/exit");
        await firstExited.promise;

        // Restart spawns a new child process that also sends id: "perm-1".
        await client.ensureStarted();
        await secondRequestSeen.promise;

        if (mode === "resolve") {
          firstPermission.resolve({ outcome: { outcome: "selected", optionId: "stale_allow" } });
        } else {
          firstPermission.reject(new Error("stale permission error"));
        }
        await waitForMicrotasks();
        assert.deepEqual(receivedBySecond, []);

        secondPermission.resolve({ outcome: { outcome: "selected", optionId: "fresh_allow" } });
        await secondReceived.promise;
        assert.deepEqual(receivedBySecond, [
          {
            jsonrpc: "2.0",
            id: "perm-1",
            result: { outcome: { outcome: "selected", optionId: "fresh_allow" } },
          },
        ]);
        assert.deepEqual(unhandled, []);
      } finally {
        process.off("unhandledRejection", onUnhandled);
        await client.close();
      }
    }
  });
});

describe("pickPermissionOption", () => {
  it("never selects allow_always for an allow decision when no allow_once option is offered", () => {
    const options = [
      { optionId: "always", kind: "allow_always", name: "Always allow" },
      { optionId: "no", kind: "reject_once", name: "Deny" },
    ];
    assert.deepEqual(pickPermissionOption(options, "allow"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(options, "approve"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(options, "yes"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(options, "allow_always"), {
      outcome: { outcome: "selected", optionId: "always" },
    });
    assert.deepEqual(pickPermissionOption(options, "always"), {
      outcome: { outcome: "selected", optionId: "always" },
    });
    assert.deepEqual(pickPermissionOption(options, "deny"), {
      outcome: { outcome: "selected", optionId: "no" },
    });
  });

  it("handles requests offering only allow_always", () => {
    const options = [{ optionId: "perm_forever", kind: "allow_always", name: "Always allow" }];
    assert.deepEqual(pickPermissionOption(options, "allow"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(options, "allow_always"), {
      outcome: { outcome: "selected", optionId: "perm_forever" },
    });
    assert.deepEqual(pickPermissionOption(options, "perm_forever"), {
      outcome: { outcome: "selected", optionId: "perm_forever" },
    });
    assert.deepEqual(pickPermissionOption(options, "deny"), {
      outcome: { outcome: "cancelled" },
    });
  });

  it("selects the matching option when both allow_once and allow_always are offered", () => {
    const options = [
      { optionId: "once", kind: "allow_once", name: "Allow once" },
      { optionId: "always", kind: "allow_always", name: "Always allow" },
      { optionId: "no", kind: "reject_once", name: "Deny" },
    ];
    assert.deepEqual(pickPermissionOption(options, "allow"), {
      outcome: { outcome: "selected", optionId: "once" },
    });
    assert.deepEqual(pickPermissionOption(options, "allow_always"), {
      outcome: { outcome: "selected", optionId: "always" },
    });
    assert.deepEqual(pickPermissionOption(options, "once"), {
      outcome: { outcome: "selected", optionId: "once" },
    });
    assert.deepEqual(pickPermissionOption(options, "always"), {
      outcome: { outcome: "selected", optionId: "always" },
    });
    assert.deepEqual(pickPermissionOption(options, "cancel"), {
      outcome: { outcome: "cancelled" },
    });
  });

  it("never fabricates an optionId when no options are offered or decision is unoffered", () => {
    assert.deepEqual(pickPermissionOption([], "allow"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption([], "allow_always"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption([], "deny"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption([], "allow_once"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(
      pickPermissionOption([{ optionId: "once", kind: "allow_once" }], "unoffered"),
      { outcome: { outcome: "cancelled" } },
    );
    assert.deepEqual(
      pickPermissionOption([{ optionId: "once", kind: "allow_once" }], "allow_always"),
      { outcome: { outcome: "cancelled" } },
    );
    assert.deepEqual(pickPermissionOption([{ optionId: "", kind: "allow_once" }], "allow"), {
      outcome: { outcome: "cancelled" },
    });
  });

  it("respects kindless always/never naming and rejects permanent fallback on deny", () => {
    const kindlessAlways = [{ optionId: "perm_allow_all", name: "Always allow" }];
    assert.deepEqual(pickPermissionOption(kindlessAlways, "allow"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(kindlessAlways, "allow_always"), {
      outcome: { outcome: "selected", optionId: "perm_allow_all" },
    });

    const neverAllow = [{ optionId: "never", kind: "reject_always", name: "Never allow" }];
    assert.deepEqual(pickPermissionOption(neverAllow, "allow_always"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(neverAllow, "deny"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(neverAllow, "never"), {
      outcome: { outcome: "selected", optionId: "never" },
    });

    const kindlessNever = [{ optionId: "never_allow_custom", name: "Never allow" }];
    assert.deepEqual(pickPermissionOption(kindlessNever, "deny"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(kindlessNever, "never_allow_custom"), {
      outcome: { outcome: "selected", optionId: "never_allow_custom" },
    });
  });
});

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

describe("resolveSpawnCommand", () => {
  it("leaves commands unchanged on POSIX", () => {
    const resolved = resolveSpawnCommand("agy", ["acp", "--sandbox"], {
      platform: "darwin",
      env: { PATH: "/usr/local/bin" },
    });
    assert.deepEqual(resolved, { command: "agy", args: ["acp", "--sandbox"] });
  });

  it("resolves bare agy to agy.exe via PATH and PATHEXT on Windows", () => {
    const files = new Set(["c:\\users\\dev\\appdata\\local\\agy\\bin\\agy.exe"]);
    const resolved = resolveSpawnCommand("agy", ["acp", "--sandbox"], {
      platform: "win32",
      env: {
        Path: "C:\\Windows\\System32;C:\\Users\\dev\\AppData\\Local\\agy\\bin",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      },
      isFile: (candidate) => files.has(candidate.toLowerCase()),
    });
    assert.deepEqual(resolved, {
      command: "C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.EXE",
      args: ["acp", "--sandbox"],
    });
  });

  it("wraps .cmd shims safely via cmd.exe without shell: true on Windows", () => {
    const cmdPath = "C:\\Program Files\\Antigravity\\agy.cmd";
    const resolved = resolveSpawnCommand("agy", ["acp", "--sandbox"], {
      platform: "win32",
      env: {
        PATH: "C:\\Program Files\\Antigravity",
        PATHEXT: ".EXE;.CMD",
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
      },
      isFile: (candidate) => candidate.toLowerCase() === cmdPath.toLowerCase(),
    });
    assert.deepEqual(resolved, {
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\Program Files\\Antigravity\\agy.CMD" acp --sandbox"'],
      windowsVerbatimArguments: true,
    });
  });

  it("prefers PATHEXT match over sibling extensionless file when command has a directory", () => {
    const extensionless = "C:\\Users\\dev\\AppData\\Roaming\\npm\\agy";
    const cmdShim = `${extensionless}.cmd`;
    const files = new Set([extensionless.toLowerCase(), cmdShim.toLowerCase()]);
    const resolved = resolveSpawnCommand(extensionless, ["acp", "C:\\My Dir\\"], {
      platform: "win32",
      env: {
        PATHEXT: ".EXE;.CMD",
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
      },
      isFile: (candidate) => files.has(candidate.toLowerCase()),
    });
    assert.deepEqual(resolved, {
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", `"${extensionless}.CMD acp "C:\\My Dir\\\\""`],
      windowsVerbatimArguments: true,
    });
  });
});

function createSlowInitServerScript(logPath: string, delayMs: number): string {
  return `
const fs = require("node:fs");
const readline = require("node:readline");
const logPath = ${JSON.stringify(logPath)};
const delayMs = ${delayMs};
const mode = process.env.TEST_INIT_MODE ?? "ok";
let sessionNum = 0;

function record(event) {
  fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...event }) + "\\n");
}

record({ event: "start" });

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    record({ event: "initialize", id: msg.id });
    const count = fs.readFileSync(logPath, "utf8")
      .trim()
      .split("\\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.event === "initialize").length;
    setTimeout(() => {
      if (mode === "fail-first-rpc" && count === 1) {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: "init failed once" },
        }) + "\\n");
        return;
      }
      if (mode === "exit-first" && count === 1) {
        process.exit(1);
      }
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: 1 },
      }) + "\\n");
    }, delayMs);
  } else if (msg.method === "session/new") {
    sessionNum += 1;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sess-" + sessionNum },
    }) + "\\n");
  } else if (msg.method === "session/set_config_option") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { ok: true },
    }) + "\\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    }) + "\\n");
  }
});
`;
}

function readEventLog(logPath: string): Array<{ pid: number; event: string; id?: number }> {
  if (!fs.existsSync(logPath)) return [];
  const raw = fs.readFileSync(logPath, "utf8").trim();
  if (!raw) return [];
  return raw.split("\n").map((line) => JSON.parse(line));
}

describe("AcpClient concurrent ensureStarted()", () => {
  it("shares a single process start and initialize across concurrent ensureStarted() calls", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-acp-init-"));
    const logPath = path.join(tmpDir, "events.jsonl");
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", createSlowInitServerScript(logPath, 150)],
    });

    try {
      await Promise.all([client.ensureStarted(), client.ensureStarted(), client.ensureStarted()]);

      const events = readEventLog(logPath);
      const starts = events.filter((e) => e.event === "start");
      const inits = events.filter((e) => e.event === "initialize");
      assert.equal(starts.length, 1);
      assert.equal(inits.length, 1);
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("sends a single initialize across concurrent WorkerManager.spawnWorker() calls", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-acp-spawn-"));
    const logPath = path.join(tmpDir, "events.jsonl");
    const manager = new WorkerManager({
      acpCommand: process.execPath,
      acpArgs: ["-e", createSlowInitServerScript(logPath, 150)],
      sandbox: false,
      enableLoopbackMcp: false,
    });

    try {
      await manager.start();
      const spawned = await Promise.all([
        manager.spawnWorker({ name: "w1", prompt: "hi 1" }),
        manager.spawnWorker({ name: "w2", prompt: "hi 2" }),
        manager.spawnWorker({ name: "w3", prompt: "hi 3" }),
      ]);
      assert.equal(spawned.length, 3);

      const events = readEventLog(logPath);
      const starts = events.filter((e) => e.event === "start");
      const inits = events.filter((e) => e.event === "initialize");
      assert.equal(starts.length, 1);
      assert.equal(inits.length, 1);
    } finally {
      await manager.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects all waiting callers when initialize returns an error and allows retry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-acp-init-rpc-err-"));
    const logPath = path.join(tmpDir, "events.jsonl");
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", createSlowInitServerScript(logPath, 100)],
      env: { ...process.env, TEST_INIT_MODE: "fail-first-rpc" },
    });

    try {
      const results = await Promise.allSettled([
        client.ensureStarted(),
        client.ensureStarted(),
        client.ensureStarted(),
      ]);
      for (const result of results) {
        assert.equal(result.status, "rejected");
        assert.ok(result.reason instanceof AcpJsonRpcError);
        assert.equal(result.reason.message, "init failed once");
      }

      let events = readEventLog(logPath);
      assert.equal(events.filter((e) => e.event === "start").length, 1);
      assert.equal(events.filter((e) => e.event === "initialize").length, 1);

      await client.ensureStarted();

      events = readEventLog(logPath);
      assert.equal(events.filter((e) => e.event === "start").length, 1);
      assert.equal(events.filter((e) => e.event === "initialize").length, 2);
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects all waiting callers when the process exits during initialize and respawns on retry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-acp-init-exit-"));
    const logPath = path.join(tmpDir, "events.jsonl");
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", createSlowInitServerScript(logPath, 100)],
      env: { ...process.env, TEST_INIT_MODE: "exit-first" },
    });

    try {
      const results = await Promise.allSettled([
        client.ensureStarted(),
        client.ensureStarted(),
        client.ensureStarted(),
      ]);
      for (const result of results) {
        assert.equal(result.status, "rejected");
        assert.match(String(result.reason), /ACP process exited/);
      }

      let events = readEventLog(logPath);
      assert.equal(events.filter((e) => e.event === "start").length, 1);
      assert.equal(events.filter((e) => e.event === "initialize").length, 1);

      await client.ensureStarted();

      events = readEventLog(logPath);
      const starts = events.filter((e) => e.event === "start");
      assert.equal(starts.length, 2);
      assert.notEqual(starts[0]?.pid, starts[1]?.pid);
      assert.equal(events.filter((e) => e.event === "initialize").length, 2);
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects all waiting callers when spawn fails and clears dead process state for retry", async () => {
    const client = new AcpClient({
      command: path.join(os.tmpdir(), `telra-missing-binary-${process.pid}-${Date.now()}`),
      args: ["acp"],
    });

    try {
      const first = await Promise.allSettled([
        client.ensureStarted(),
        client.ensureStarted(),
        client.ensureStarted(),
      ]);
      for (const result of first) {
        assert.equal(result.status, "rejected");
        assert.match(String(result.reason), /ENOENT/);
      }
      assert.equal(client.isAlive, false);

      const second = await client.ensureStarted().then(
        () => null,
        (err: unknown) => err,
      );
      assert.match(String(second), /ENOENT/);
      assert.equal(client.isAlive, false);
    } finally {
      await client.close();
    }
  });

  it("does not join a closing start promise after close()", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-acp-init-close-"));
    const logPath = path.join(tmpDir, "events.jsonl");
    const client = new AcpClient({
      command: process.execPath,
      args: ["-e", createSlowInitServerScript(logPath, 150)],
    });

    try {
      const first = client.ensureStarted();
      await waitForMicrotasks();
      const closePromise = client.close();
      const second = client.ensureStarted();

      await Promise.all([first.catch(() => {}), closePromise, second]);

      const events = readEventLog(logPath);
      const starts = events.filter((e) => e.event === "start");
      assert.equal(starts.length, 2);
      assert.notEqual(starts[0]?.pid, starts[1]?.pid);
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
