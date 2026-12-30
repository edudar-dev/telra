import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { startDaemon } from "../../src/daemon.ts";
import { UI_RESOURCE_URI } from "../../src/types.ts";
import { MOCK_ACP, runMcpSession, UI_CAPABILITIES } from "../helpers/worker-test-utils.ts";

const REVISION = "2026-07-28";
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;
const PRIVATE_UNCACHED = { ttlMs: 0, cacheScope: "private" };

interface Reply {
  id?: number;
  error?: { code: number; data?: unknown };
  result?: {
    resultType?: string;
    ttlMs?: number;
    cacheScope?: string;
    supportedVersions?: string[];
    capabilities?: Record<string, unknown>;
    tools?: Array<{ name: string }>;
    resources?: Array<{ uri: string }>;
    contents?: Array<{ text: string }>;
    structuredContent?: { workers?: unknown[] };
    _meta?: Record<string, unknown>;
  };
}

function meta(capabilities: Record<string, unknown> = {}, version: unknown = REVISION) {
  return {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientCapabilities": capabilities,
  };
}

function request(
  id: number,
  method: string,
  params: Record<string, unknown> = {},
  _meta: Record<string, unknown> = meta(),
) {
  return { jsonrpc: "2.0", id, method, params: { ...params, _meta } };
}

async function exchange(requests: unknown[], env?: Record<string, string>) {
  const replies = (await runMcpSession(requests, env)) as Reply[];
  return (id: number): Reply => {
    const reply = replies.find((r) => r.id === id);
    assert.ok(reply, `no reply to request ${id}`);
    return reply;
  };
}

function assertCompleteAndCacheable(reply: Reply): void {
  assert.equal(reply.result?.resultType, "complete");
  assert.equal(reply.result?.ttlMs, PRIVATE_UNCACHED.ttlMs);
  assert.equal(reply.result?.cacheScope, PRIVATE_UNCACHED.cacheScope);
}

describe("telra_workers without initialize (2026-07-28)", () => {
  it("is discovered, lists tools and serves the sidebar resource", async () => {
    const reply = await exchange([
      request(1, "server/discover"),
      request(2, "tools/list"),
      request(3, "resources/list"),
      request(4, "resources/read", { uri: UI_RESOURCE_URI }),
    ]);
    for (const id of [1, 2, 3, 4]) assertCompleteAndCacheable(reply(id));
    assert.deepEqual(reply(1).result?.supportedVersions, [REVISION]);
    assert.deepEqual(reply(1).result?.capabilities, { tools: {}, resources: {} });
    const serverInfo = reply(1).result?._meta?.["io.modelcontextprotocol/serverInfo"];
    assert.equal((serverInfo as { name?: string } | undefined)?.name, "telra");
    assert.ok(reply(2).result?.tools?.some((t) => t.name === "spawn_worker"));
    assert.deepEqual(
      reply(3).result?.resources?.map((r) => r.uri),
      [UI_RESOURCE_URI],
    );
    assert.match(reply(4).result?.contents?.[0]?.text ?? "", /<html/i);
  });

  it("calls a tool", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sl-"));
    const daemon = await startDaemon({
      runtimeDir,
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
    });
    try {
      const reply = await exchange([request(1, "tools/call", { name: "list_workers" })], {
        TELRA_RUNTIME_DIR: runtimeDir,
      });
      assert.equal(reply(1).result?.resultType, "complete");
      assert.equal(reply(1).result?.ttlMs, undefined);
      assert.deepEqual(reply(1).result?.structuredContent?.workers, []);
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("offers app-only tools to the request that declares UI support, not the next", async () => {
    const reply = await exchange([
      request(1, "tools/list", {}, meta(UI_CAPABILITIES)),
      request(2, "tools/list"),
      request(3, "tools/call", { name: "poll_events" }),
    ]);
    const lists = (id: number) => reply(id).result?.tools?.some((t) => t.name === "poll_events");
    assert.equal(lists(1), true);
    assert.equal(lists(2), false);
    assert.equal(reply(3).error?.code, INVALID_PARAMS);
  });

  it("rejects a version it does not support, naming the ones it does", async () => {
    const reply = await exchange([
      request(1, "server/discover", {}, meta({}, "1900-01-01")),
      request(2, "tools/list", {}, meta({}, "2025-11-25")),
    ]);
    assert.equal(reply(1).error?.code, UNSUPPORTED_PROTOCOL_VERSION);
    assert.deepEqual(reply(1).error?.data, { supported: [REVISION], requested: "1900-01-01" });
    assert.equal(reply(2).error?.code, UNSUPPORTED_PROTOCOL_VERSION);
  });

  it("rejects a request without its required _meta fields", async () => {
    const reply = await exchange([
      { jsonrpc: "2.0", id: 1, method: "server/discover", params: {} },
      request(2, "tools/list", {}, { "io.modelcontextprotocol/protocolVersion": REVISION }),
      request(3, "tools/list", {}, meta({}, 20260728)),
    ]);
    for (const id of [1, 2, 3]) assert.equal(reply(id).error?.code, INVALID_PARAMS, `id ${id}`);
  });

  it("answers an unknown resource with -32602 and handshake-only methods with -32601", async () => {
    const reply = await exchange([
      request(1, "resources/read", { uri: "ui://telra/missing.html" }),
      request(2, "initialize"),
      request(3, "ping"),
    ]);
    assert.equal(reply(1).error?.code, INVALID_PARAMS);
    assert.equal(reply(2).error?.code, METHOD_NOT_FOUND);
    assert.equal(reply(3).error?.code, METHOD_NOT_FOUND);
  });

  it("serves an initialize client in the same process as before", async () => {
    const reply = await exchange([
      request(1, "server/discover"),
      { jsonrpc: "2.0", id: 2, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "ui://telra/none" } },
    ]);
    assert.equal(reply(3).result?.resultType, undefined);
    assert.equal(reply(3).result?.ttlMs, undefined);
    assert.equal(reply(4).error?.code, -32002);
  });
});
