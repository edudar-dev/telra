import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { describe, it } from "node:test";
import { LoopbackMcpServer } from "../../src/bus/loopback-mcp.ts";

const REPLY_TIMEOUT_MS = 5_000;

function createTestBus(): LoopbackMcpServer {
  return new LoopbackMcpServer({
    postMessage: async () => ({
      ok: true,
      delivered: "main_inbox",
      message_id: "m1",
      resolved_worker_id: "main",
      resolved_name: "main",
    }),
    spawnWorker: async () => ({
      worker_id: "w-child",
      name: "child",
      conversation_id: "conv-1",
      session_id: "s-child",
      depth: 1,
      status: "running",
      warnings: [],
    }),
    followUpWorker: async (_caller, workerId) => ({
      worker_id: workerId,
      status: "running",
      mode: "prompt",
      seq: 1,
    }),
    getWorkerResult: async (_caller, workerId) => ({
      worker_id: workerId,
      conversation_id: "conv-1",
      depth: 1,
      name: "child",
      status: "idle",
      model: "",
      thought_level: "",
      mode: "auto",
      final_message: "ok",
      modified_files: [],
      tool_summary: [],
      warnings: [],
      last_seq: 1,
      main_messages: [],
    }),
    listWorkers: async () => ({ conversation_id: "conv-1", workers: [] }),
    closeWorker: async (_caller, workerId) => ({ worker_id: workerId, status: "closed" }),
  });
}

function sendRawRequest(
  urlString: string,
  method: string,
  headers: http.OutgoingHttpHeaders,
  body?: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const url = new URL(urlString);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers,
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

describe("LoopbackMcpServer Streamable HTTP compliance", () => {
  it("responds to ping with an empty JSON-RPC result", async () => {
    const bus = createTestBus();
    const url = await bus.start();
    const token = bus.registerWorker("w-1");
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { jsonrpc: "2.0", id: 7, result: {} });
    } finally {
      await bus.close();
    }
  });

  it("returns 202 with no body for any notification", async () => {
    const bus = createTestBus();
    const url = await bus.start();
    const token = bus.registerWorker("w-1");
    try {
      for (const msg of [
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
        { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } },
        { jsonrpc: "2.0", method: "notifications/custom" },
        { jsonrpc: "2.0", method: "ping" },
      ]) {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(msg),
        });
        assert.equal(res.status, 202, `expected 202 for ${msg.method}`);
        assert.equal(await res.text(), "", `expected empty body for ${msg.method}`);
      }

      // Explicit id: null is treated as a request, not a notification.
      const nullId = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: null, method: "unknown/method" }),
      });
      assert.equal(nullId.status, 200);
      assert.deepEqual(await nullId.json(), {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32601, message: "Method not found: unknown/method" },
      });
    } finally {
      await bus.close();
    }
  });

  it("negotiates Streamable HTTP protocol versions on initialize", async () => {
    const bus = createTestBus();
    const url = await bus.start();
    const token = bus.registerWorker("w-1");
    try {
      for (const [requested, expected] of [
        ["2025-11-25", "2025-11-25"],
        ["2025-06-18", "2025-06-18"],
        ["2025-03-26", "2025-03-26"],
        ["2024-11-05", "2025-11-25"],
        ["1900-01-01", "2025-11-25"],
        ["2026-07-28", "2025-11-25"],
        [123, "2025-11-25"],
        [undefined, "2025-11-25"],
      ] as const) {
        const params = requested === undefined ? {} : { protocolVersion: requested };
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params }),
        });
        assert.equal(res.status, 200);
        const json = (await res.json()) as {
          result?: { protocolVersion?: string; serverInfo?: { name?: string } };
        };
        assert.equal(json.result?.protocolVersion, expected, `requested=${String(requested)}`);
        assert.equal(json.result?.serverInfo?.name, "telra_bus");
      }

      // Non-object params must not crash the handler.
      const nullParams = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: null }),
      });
      assert.equal(nullParams.status, 200);
      const nullJson = (await nullParams.json()) as { result?: { protocolVersion?: string } };
      assert.equal(nullJson.result?.protocolVersion, "2025-11-25");
    } finally {
      await bus.close();
    }
  });

  it("rejects invalid Origin headers with 403 and allows absent or exact loopback Origin", async () => {
    const bus = createTestBus();
    const url = await bus.start();
    const parsedUrl = new URL(url);
    const expectedOrigin = parsedUrl.origin;
    const token = bus.registerWorker("w-1");
    const pingBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    try {
      // Absent Origin is allowed (typical non-browser MCP client).
      const noOrigin = await sendRawRequest(
        url,
        "POST",
        {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        pingBody,
      );
      assert.equal(noOrigin.status, 200);

      // Exact loopback Origin (and case-insensitive scheme) is allowed.
      for (const allowedOrigin of [expectedOrigin, expectedOrigin.replace("http:", "HTTP:")]) {
        const res = await sendRawRequest(
          url,
          "POST",
          {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
            Origin: allowedOrigin,
          },
          pingBody,
        );
        assert.equal(res.status, 200, `expected 200 for Origin=${allowedOrigin}`);
      }

      // Unknown, cross-origin, wrong-port, wrong-scheme, null, empty, and path-bearing Origins -> 403.
      const otherPort = Number(parsedUrl.port) === 1 ? 2 : Number(parsedUrl.port) - 1;
      for (const badOrigin of [
        "https://evil.example",
        `http://127.0.0.1:${otherPort}`,
        `https://127.0.0.1:${parsedUrl.port}`,
        `http://localhost:${parsedUrl.port}`,
        `http://127.0.0.1.evil.example:${parsedUrl.port}`,
        `${expectedOrigin}/mcp`,
        "null",
        "",
      ]) {
        const res = await sendRawRequest(
          url,
          "POST",
          {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
            Origin: badOrigin,
          },
          pingBody,
        );
        assert.equal(res.status, 403, `expected 403 for Origin=${JSON.stringify(badOrigin)}`);
        const json = JSON.parse(res.body) as {
          jsonrpc?: string;
          id?: unknown;
          error?: { code?: number };
        };
        assert.equal(json.jsonrpc, "2.0");
        assert.equal("id" in json, false);
        assert.equal(typeof json.error?.code, "number");
      }

      // Duplicate Origin headers (valid + evil) must be rejected with 403.
      const dupRaw = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(Number(parsedUrl.port), "127.0.0.1", () => {
          socket.write(
            [
              "POST /mcp HTTP/1.1",
              `Host: 127.0.0.1:${parsedUrl.port}`,
              "Content-Type: application/json",
              `Authorization: Bearer ${token}`,
              `Origin: ${expectedOrigin}`,
              "Origin: https://evil.example",
              `Content-Length: ${Buffer.byteLength(pingBody)}`,
              "Connection: close",
              "",
              pingBody,
            ].join("\r\n"),
          );
        });
        const chunks: Buffer[] = [];
        socket.on("data", (chunk: Buffer) => chunks.push(chunk));
        socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        socket.on("error", reject);
      });
      assert.match(dupRaw, /^HTTP\/1\.1 403 /);

      // Origin validation also runs before auth and GET 405 handling.
      const badGet = await sendRawRequest(url, "GET", { Origin: "https://evil.example" });
      assert.equal(badGet.status, 403);
      const unauthBadOrigin = await sendRawRequest(
        url,
        "POST",
        { "Content-Type": "application/json", Origin: "https://evil.example" },
        pingBody,
      );
      assert.equal(unauthBadOrigin.status, 403);
    } finally {
      await bus.close();
    }
  });

  it("returns 405 with Allow: POST for GET /mcp and other non-POST methods, and 404 for unknown paths", async () => {
    const bus = createTestBus();
    const url = await bus.start();
    const token = bus.registerWorker("w-1");
    try {
      for (const method of ["GET", "DELETE", "PUT"]) {
        const res = await fetch(url, {
          method,
          headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(res.status, 405, `expected 405 for ${method} /mcp`);
        assert.equal(res.headers.get("allow"), "POST");
      }

      // GET /mcp without auth also returns 405 with Allow: POST.
      const unauthGet = await fetch(url, { method: "GET" });
      assert.equal(unauthGet.status, 405);
      assert.equal(unauthGet.headers.get("allow"), "POST");

      // Unknown path still returns 404.
      const notFound = await fetch(new URL("/other", url), { method: "GET" });
      assert.equal(notFound.status, 404);
    } finally {
      await bus.close();
    }
  });

  it("rejects non-object JSON bodies with 400 Invalid Request", async () => {
    const bus = createTestBus();
    const url = await bus.start();
    const token = bus.registerWorker("w-1");
    try {
      for (const rawBody of ["null", "[]", '"hello"', "42"]) {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: rawBody,
        });
        assert.equal(res.status, 400, `expected 400 for body=${rawBody}`);
        const json = (await res.json()) as { id: null; error: { code: number } };
        assert.equal(json.id, null);
        assert.equal(json.error.code, -32600);
      }
    } finally {
      await bus.close();
    }
  });

  it("answers invalid JSON with 400 Parse error", async () => {
    const bus = createTestBus();
    const url = await bus.start();
    const token = bus.registerWorker("w-1");
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: "{not json",
      });
      assert.equal(res.status, 400);
      const json = (await res.json()) as { id: null; error: { code: number } };
      assert.equal(json.id, null);
      assert.equal(json.error.code, -32700);
    } finally {
      await bus.close();
    }
  });

  it("answers a request it fails to handle with -32603 and keeps serving", async () => {
    const bus = createTestBus();
    const url = await bus.start();
    const token = bus.registerWorker("w-1");
    const post = (message: unknown) =>
      fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(REPLY_TIMEOUT_MS),
      });
    // Converting these values to a string throws inside the handler.
    const unprintable = { toString: 1 };
    try {
      for (const message of [
        { jsonrpc: "2.0", id: 3, method: unprintable },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: unprintable } },
      ]) {
        const res = await post(message);
        const json = (await res.json()) as { id: number; error: { code: number } };
        assert.equal(json.id, 3);
        assert.equal(json.error.code, -32603);
      }
      const ping = await post({ jsonrpc: "2.0", id: 4, method: "ping" });
      assert.deepEqual(await ping.json(), { jsonrpc: "2.0", id: 4, result: {} });
    } finally {
      await bus.close();
    }
  });
});
