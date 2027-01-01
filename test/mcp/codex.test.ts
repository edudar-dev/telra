import assert from "node:assert/strict";
import { it } from "node:test";
import { startDaemon } from "../../src/daemon.ts";
import type { ToolDefinition } from "../../src/mcp/mcp-schema.ts";
import { spawnScopedPair, startTestDaemon } from "../helpers/daemon-test-utils.ts";
import { runMcpSession, UI_CAPABILITIES } from "../helpers/worker-test-utils.ts";

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: UI_CAPABILITIES },
};

it("advertises exactly one Codex thread entrypoint", async () => {
  const replies = await runMcpSession(
    [initialize, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }],
    { TELRA_HOST: "codex" },
  );
  const listed = replies.find((reply) => reply.id === 2)?.result as { tools: ToolDefinition[] };
  assert.ok(listed);
  const { tools } = listed;
  assert.deepEqual(
    tools.filter((tool) => tool._meta?.["openai/ui"]).map((tool) => tool.name),
    ["open_workers_pane"],
  );
  const pane = tools.find((tool) => tool.name === "open_workers_pane");
  assert.equal(pane?.title, "Telra");
  assert.deepEqual(pane?._meta, {
    ui: { resourceUri: "ui://telra/sidebar.html" },
    "openai/ui": { entrypoints: [{ type: "thread" }] },
  });
  assert.doesNotMatch(JSON.stringify(tools), /antigravity|agy acp|aux_pane/i);
});

it("uses the calling thread for the pane, model and sidebar and refuses worker launches", async (t) => {
  // Seed the isolated store with the mock agent before selecting the host that refuses launches.
  const fixture = await startTestDaemon();
  t.after(fixture.close);
  const { wConvA, wConvB } = await spawnScopedPair(fixture.daemon.manager);
  await fixture.daemon.close();
  process.env.TELRA_HOST = "codex";
  t.after(() => {
    delete process.env.TELRA_HOST;
  });
  const { runtimeDir } = fixture;
  const daemon = await startDaemon({ runtimeDir });
  t.after(daemon.close);
  const call = (id: number, name: string, threadId: string, args = {}) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args, _meta: { threadId } },
  });
  const replies = await runMcpSession(
    [
      initialize,
      call(2, "open_workers_pane", "draft"),
      call(3, "open_workers_pane", wConvA.conversation_id),
      call(4, "list_workers", wConvA.conversation_id, { conversation_id: wConvB.conversation_id }),
      call(5, "poll_events", wConvB.conversation_id, {
        conversation_id: wConvA.conversation_id,
        worker_id: wConvA.worker_id,
      }),
      call(6, "list_workers", " ", { conversation_id: wConvA.conversation_id }),
      call(7, "spawn_worker", wConvA.conversation_id, { prompt: "hello" }),
    ],
    { TELRA_HOST: "codex", TELRA_RUNTIME_DIR: runtimeDir, ANTIGRAVITY_CONVERSATION_ID: "other" },
  );
  const result = (id: number) =>
    replies.find((reply) => reply.id === id)?.result as {
      isError?: boolean;
      content: { text: string }[];
      structuredContent?: { conversation_id: string; workers: { worker_id: string }[] };
    };
  assert.equal(result(2).structuredContent?.conversation_id, "draft");
  assert.deepEqual(result(2).structuredContent?.workers, []);
  for (const [id, worker] of [
    [3, wConvA],
    [4, wConvA],
    [5, wConvB],
  ] as const) {
    const content = result(id).structuredContent;
    assert.equal(content?.conversation_id, worker.conversation_id);
    assert.deepEqual(
      content?.workers.map((w) => w.worker_id),
      [worker.worker_id],
    );
  }
  assert.equal(result(6).isError, true);
  assert.equal(result(7).isError, true);
  assert.match(result(7).content[0]?.text ?? "", /Codex workers are not available/i);
  assert.equal(result(7).structuredContent, undefined);
});
