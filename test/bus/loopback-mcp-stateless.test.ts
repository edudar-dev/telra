import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TELRA_BUS_TOOLS } from "../../src/bus/bus-tools.ts";
import { createTestBus } from "../helpers/bus-test-utils.ts";

const REVISION = "2026-07-28";
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;
const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;

interface Reply {
  status: number;
  error?: { code: number; data?: unknown };
  result?: {
    resultType?: string;
    ttlMs?: number;
    cacheScope?: string;
    supportedVersions?: string[];
    capabilities?: unknown;
    tools?: unknown[];
    structuredContent?: { workers?: unknown[] };
    _meta?: Record<string, { name?: string }>;
  };
}

interface Request {
  method: string;
  params?: Record<string, unknown>;
  meta?: Record<string, unknown>;
  /** Replaces the headers a conforming client sends; `undefined` drops one. */
  headers?: Record<string, string | undefined>;
}

const META = {
  "io.modelcontextprotocol/protocolVersion": REVISION,
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function withBus(run: (post: (request: Request) => Promise<Reply>) => Promise<void>) {
  const bus = createTestBus();
  const url = await bus.start();
  const token = bus.registerWorker("w-1");
  try {
    await run(async ({ method, params = {}, meta = META, headers = {} }) => {
      const sent: Record<string, string | undefined> = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": REVISION,
        "Mcp-Method": method,
        "Mcp-Name": typeof params.name === "string" ? params.name : undefined,
        ...headers,
      };
      const res = await fetch(url, {
        method: "POST",
        headers: Object.entries(sent).filter((h): h is [string, string] => h[1] !== undefined),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: { ...params, _meta: meta },
        }),
      });
      return { ...((await res.json()) as Omit<Reply, "status">), status: res.status };
    });
  } finally {
    await bus.close();
  }
}

const base64 = (value: string) => `=?base64?${Buffer.from(value).toString("base64")}?=`;
const LIST_WORKERS = { method: "tools/call", params: { name: "list_workers", arguments: {} } };

describe("telra_bus on MCP revision 2026-07-28", () => {
  it("discovers, lists and calls without initialize", async () => {
    await withBus(async (post) => {
      const discovered = await post({ method: "server/discover" });
      assert.deepEqual(discovered.result?.supportedVersions, [REVISION]);
      assert.deepEqual(discovered.result?.capabilities, { tools: {} });

      const listed = await post({ method: "tools/list" });
      assert.equal(listed.result?.tools?.length, TELRA_BUS_TOOLS.length);

      for (const reply of [discovered, listed]) {
        assert.equal(reply.status, 200);
        assert.equal(reply.result?.resultType, "complete");
        assert.equal(reply.result?.ttlMs, 0);
        assert.equal(reply.result?.cacheScope, "private");
        assert.equal(
          reply.result?._meta?.["io.modelcontextprotocol/serverInfo"]?.name,
          "telra_bus",
        );
      }

      const called = await post(LIST_WORKERS);
      assert.equal(called.status, 200);
      assert.equal(called.result?.resultType, "complete");
      assert.equal(called.result?.ttlMs, undefined);
      assert.deepEqual(called.result?.structuredContent?.workers, []);
    });
  });

  it("accepts a Base64-encoded Mcp-Name", async () => {
    await withBus(async (post) => {
      const reply = await post({
        ...LIST_WORKERS,
        headers: { "Mcp-Name": base64("list_workers") },
      });
      assert.equal(reply.status, 200);
      assert.deepEqual(reply.result?.structuredContent?.workers, []);
    });
  });

  it("rejects missing or mismatched headers", async () => {
    await withBus(async (post) => {
      for (const headers of [
        { "MCP-Protocol-Version": undefined },
        { "MCP-Protocol-Version": "2025-11-25" },
        { "Mcp-Method": undefined },
        { "Mcp-Method": "tools/list" },
        { "Mcp-Method": base64("tools/call") },
        { "MCP-Protocol-Version": base64(REVISION) },
        { "Mcp-Name": undefined },
        { "Mcp-Name": "close_worker" },
        { "Mcp-Name": "=?base64?not base64?=" },
      ]) {
        const reply = await post({ ...LIST_WORKERS, headers });
        assert.equal(reply.status, 400, JSON.stringify(headers));
        assert.equal(reply.error?.code, HEADER_MISMATCH, JSON.stringify(headers));
      }
    });
  });

  it("rejects an unsupported version and incomplete _meta with 400", async () => {
    await withBus(async (post) => {
      const unsupported = await post({
        method: "tools/list",
        meta: { ...META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" },
        // Mcp-Method belongs to this revision, so another one need not send it.
        headers: { "MCP-Protocol-Version": "1900-01-01", "Mcp-Method": undefined },
      });
      assert.equal(unsupported.status, 400);
      assert.equal(unsupported.error?.code, UNSUPPORTED_PROTOCOL_VERSION);
      assert.deepEqual(unsupported.error?.data, {
        supported: [REVISION],
        requested: "1900-01-01",
      });

      const { "io.modelcontextprotocol/clientCapabilities": _, ...noCapabilities } = META;
      for (const meta of [noCapabilities, {}]) {
        const reply = await post({ method: "tools/list", meta });
        assert.equal(reply.status, 400, JSON.stringify(meta));
        assert.equal(reply.error?.code, INVALID_PARAMS, JSON.stringify(meta));
      }
    });
  });

  it("answers methods the revision lacks with 404", async () => {
    await withBus(async (post) => {
      for (const method of ["initialize", "ping", "resources/list"]) {
        const reply = await post({ method });
        assert.equal(reply.status, 404, method);
        assert.equal(reply.error?.code, METHOD_NOT_FOUND, method);
      }
    });
  });
});
