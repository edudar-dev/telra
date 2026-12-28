import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AcpClient } from "../src/acp-client.ts";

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
});
