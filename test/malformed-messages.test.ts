import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import { MCP_BIN } from "./helpers/worker-test-utils.ts";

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
function runStdioLines(lines: string[]): Promise<{ code: number | null; replies: Reply[] }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_BIN], { timeout: STDIO_TIMEOUT_MS });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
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
