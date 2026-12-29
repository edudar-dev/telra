import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AcpClient, pickPermissionOption, resolveSpawnCommand } from "../src/acp-client.ts";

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
