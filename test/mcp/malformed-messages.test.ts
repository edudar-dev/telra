import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { daemonHttpRequest } from "../../src/daemon/daemon-client.ts";
import { startDaemon } from "../../src/daemon.ts";
import type { LoopbackMcpHandlers } from "../../src/bus/bus-tool-calls.ts";
import { LoopbackMcpServer } from "../../src/bus/loopback-mcp.ts";
import { MAX_REQUEST_BODY_BYTES, type RuntimeInfo } from "../../src/types.ts";
import { MCP_BIN } from "../helpers/worker-test-utils.ts";

const STDIO_TIMEOUT_MS = 10_000;
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const INTERNAL_ERROR = -32603;

interface Reply {
  id: number | string | null;
  result?: unknown;
  error?: { code: number };
}

// Writes raw lines, then closes stdin and collects every reply until the server exits.
// The runtime directory is private so the server cannot reach the developer's daemon.
function runStdioLines(lines: string[]): Promise<{ code: number | null; replies: Reply[] }> {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-stdio-"));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_BIN], {
      env: { ...process.env, TELRA_RUNTIME_DIR: runtimeDir },
      timeout: STDIO_TIMEOUT_MS,
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
      const replies = stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Reply);
      resolve({ code, replies });
    });
    child.stdin.end(lines.map((line) => `${line}\n`).join(""));
  });
}

const PING = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
const PONG: Reply & { jsonrpc: string } = { jsonrpc: "2.0", id: 1, result: {} };

describe("telra_workers stdio server with malformed input", () => {
  for (const [label, line, code] of [
    ["null", "null", INVALID_REQUEST],
    ["a number", "42", INVALID_REQUEST],
    ["a string", '"hello"', INVALID_REQUEST],
    ["an array", "[]", INVALID_REQUEST],
    ["invalid JSON", "{not json", PARSE_ERROR],
  ] as const) {
    it(`answers ${label} with ${code} and keeps running`, async () => {
      const { code: exitCode, replies } = await runStdioLines([line, PING]);
      assert.equal(exitCode, 0);
      assert.equal(replies.length, 2);
      assert.equal(replies[0]?.id, null);
      assert.equal(replies[0]?.error?.code, code);
      assert.deepEqual(replies[1], PONG);
    });
  }

  it("answers a request it fails to handle with -32603 and keeps running", async () => {
    // Converting this tool name to a string throws inside the handler.
    const unprintable = JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: { toString: 1 } },
    });
    const { code, replies } = await runStdioLines([unprintable, PING]);
    assert.equal(code, 0);
    // Replies are matched by id: the server does not promise request order.
    assert.equal(replies.find((reply) => reply.id === 7)?.error?.code, INTERNAL_ERROR);
    assert.deepEqual(
      replies.find((reply) => reply.id === 1),
      PONG,
    );
  });
});

describe("request body size limit", () => {
  const oversized = "x".repeat(MAX_REQUEST_BODY_BYTES + 1);

  it("is enforced by the daemon, which keeps serving", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-body-"));
    const daemon = await startDaemon({ runtimeDir, idleTimeoutMs: 0 });
    try {
      const res = await daemonHttpRequest<{ error: { code: string } }>(
        daemon.info,
        "POST",
        "/workers/close",
        { worker_id: oversized },
      );
      assert.equal(res.status, 413);
      assert.equal(res.data.error.code, "PAYLOAD_TOO_LARGE");
      assert.equal((await daemonHttpRequest(daemon.info, "GET", "/health")).status, 200);
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("is enforced by telra_bus", async () => {
    const bus = new LoopbackMcpServer({} as LoopbackMcpHandlers);
    const url = await bus.start();
    const token = bus.registerWorker("w-1");
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: oversized,
      });
      assert.equal(res.status, 413);
      const json = (await res.json()) as { id: null; error: { code: number } };
      assert.equal(json.id, null);
      assert.equal(json.error.code, INVALID_REQUEST);
    } finally {
      await bus.close();
    }
  });
});

function sendRawDaemonPost(
  info: RuntimeInfo,
  urlPath: string,
  rawBody: string,
): Promise<{ status: number; data: { error?: { code?: string; message?: string } } }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${info.token}`,
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(rawBody)),
    };
    const options: http.RequestOptions =
      info.transport === "unix"
        ? { socketPath: info.socketPath, path: urlPath, method: "POST", headers, timeout: 5_000 }
        : {
            host: info.host ?? "127.0.0.1",
            port: info.port,
            path: urlPath,
            method: "POST",
            headers,
            timeout: 5_000,
          };
    const req = http.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({
          status: res.statusCode ?? 0,
          data: text ? (JSON.parse(text) as { error?: { code?: string; message?: string } }) : {},
        });
      });
    });
    req.on("error", reject);
    req.end(rawBody);
  });
}

describe("daemon request body validation", () => {
  it("refuses non-object and invalid JSON bodies with 400 and keeps serving", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-json-"));
    const daemon = await startDaemon({ runtimeDir, idleTimeoutMs: 0 });
    try {
      for (const [label, rawBody] of [
        ["null", "null"],
        ["a number", "42"],
        ["a boolean", "true"],
        ["a string", '"hello"'],
        ["an array", "[]"],
        ["invalid JSON", "{not json"],
      ] as const) {
        const res = await sendRawDaemonPost(daemon.info, "/workers/spawn", rawBody);
        assert.equal(res.status, 400, `expected 400 for ${label}, got ${res.status}`);
        assert.equal(
          res.data.error?.code,
          "INVALID_JSON",
          `expected INVALID_JSON for ${label}, got ${res.data.error?.code}`,
        );
      }

      const empty = await sendRawDaemonPost(daemon.info, "/workers/spawn", "");
      assert.equal(empty.status, 400);
      assert.equal(empty.data.error?.code, "INVALID_INPUT");

      assert.equal((await daemonHttpRequest(daemon.info, "GET", "/health")).status, 200);
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
