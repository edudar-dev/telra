import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { it } from "node:test";
import config from "../../.codex-plugin/mcp.json" with { type: "json" };
import { startDaemon } from "../../src/daemon.ts";
import type { ToolDefinition } from "../../src/mcp/mcp-schema.ts";
import { spawnScopedPair, startTestDaemon } from "../helpers/daemon-test-utils.ts";
import { MOCK_ACP } from "../helpers/worker-test-utils.ts";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";
import { isolatedMcpEnv, runMcpSession, UI_CAPABILITIES } from "../helpers/worker-test-utils.ts";

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: UI_CAPABILITIES },
};

it("launches the configured Codex server directly on every platform", (t) => {
  const server = config.mcpServers.workers;
  // Windows cannot launch an extensionless shebang script.
  assert.equal(server.command, "node");
  const { env, removeRuntimeDir } = isolatedMcpEnv(server.env);
  t.after(removeRuntimeDir);
  const requests = [initialize, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }];
  const output = execFileSync(server.command, server.args, {
    cwd: server.cwd,
    env,
    input: `${requests.map((request) => JSON.stringify(request)).join("\n")}\n`,
    encoding: "utf8",
    timeout: 10_000,
  });
  const replies = output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const tools: ToolDefinition[] = replies.find((reply) => reply.id === 2)?.result.tools;
  assert.ok(tools.some((tool) => tool._meta?.["openai/ui"]));
});

it("opens the sidebar with the tools Codex advertises without the UI extension", async () => {
  const replies = await runMcpSession(
    [
      { ...initialize, params: { protocolVersion: "2025-11-25" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "resources/read",
        params: { uri: "ui://telra/sidebar.html" },
      },
    ],
    { TELRA_HOST: "codex" },
  );
  const catalog = replies.find((r) => r.id === 2)?.result as { tools: ToolDefinition[] };
  const resource = replies.find((r) => r.id === 3)?.result as { contents: { text: string }[] };
  const sidebar = createSidebarHarness({ html: resource.contents[0]?.text });
  await sidebar.answerInit({ hostContext: {}, hostCapabilities: {} });
  const available = catalog.tools.map((tool) => tool.name);
  assert.ok(!available.includes("poll_events"));
  const first = sidebar.toolCalls("poll_events")[0];
  assert.ok(first);
  sidebar.sendFromHost({
    jsonrpc: "2.0",
    id: first.id,
    error: { code: -32602, message: "Unknown tool: poll_events" },
  });
  await sidebar.flush();
  const poll = sidebar.toolCalls("list_workers")[0];
  assert.ok(poll);
  assert.ok(available.includes(poll.params.name));
  sidebar.respond(poll.id, { structuredContent: { conversation_id: "draft", workers: [] } });
  await sidebar.flush();
  assert.equal(sidebar.toolCalls("list_workers").at(-1)?.params.arguments.conversation_id, "draft");
  assert.equal(sidebar.toolCalls("poll_events").length, 1);
  const stream = sidebar.elementsById.get("stream") as { children: { innerHTML: string }[] };
  assert.match(stream.children[0]?.innerHTML ?? "", /spawn_worker/);
  const next = sidebar.toolCalls("list_workers").at(-1);
  assert.ok(next);
  const worker = {
    worker_id: "w",
    name: "worker",
    status: "needs_permission",
    pending_permissions: 1,
  };
  sidebar.respond(next.id, { structuredContent: { conversation_id: "draft", workers: [worker] } });
  await sidebar.flush();
  assert.match(stream.children[0]?.innerHTML ?? "", /approval/i);
  for (const id of ["promptInput", "steerBtn", "interruptBtn"]) {
    assert.equal(sidebar.elementsById.get(id)?.disabled, true);
  }
  const bar = sidebar.elementsById.get("configBar") as { style: { display: string } };
  assert.equal(bar.style.display, "none");
  const closed = createSidebarHarness({ html: resource.contents[0]?.text });
  await closed.answerInit({ hostContext: {}, hostCapabilities: {} });
  const late = closed.toolCalls("poll_events")[0];
  assert.ok(late);
  closed.sendFromHost({ jsonrpc: "2.0", id: 100, method: "ui/resource-teardown" });
  closed.sendFromHost({
    jsonrpc: "2.0",
    id: late.id,
    error: { code: -32602, message: "Unknown tool: poll_events" },
  });
  await closed.flush();
  assert.equal(closed.toolCalls("list_workers").length, 0);
});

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
  const icons = pane?.icons ?? [];
  assert.deepEqual(icons.map((icon) => icon.theme).sort(), ["dark", "light"]);
  const sources = icons.map(({ theme, src, mimeType, sizes }) => {
    assert.equal(mimeType, "image/svg+xml");
    assert.deepEqual(sizes, ["any"]);
    const prefix = "data:image/svg+xml;base64,";
    assert.ok(src.startsWith(prefix));
    const svg = Buffer.from(src.slice(prefix.length), "base64").toString();
    const ink = theme === "light" ? "#000" : "#fff";
    assert.ok(svg.includes(ink));
    assert.doesNotMatch(svg, /<rect|href=/);
    return svg.replaceAll(ink, "ink");
  });
  assert.equal(sources[0], sources[1]);
  assert.deepEqual(pane?._meta, {
    ui: { resourceUri: "ui://telra/sidebar.html" },
    "openai/ui": { entrypoints: [{ type: "thread" }] },
  });
  assert.doesNotMatch(JSON.stringify(tools), /antigravity|agy acp|aux_pane/i);
});

it("uses the calling thread for the pane, launches and sidebar", async (t) => {
  const fixture = await startTestDaemon();
  const { wConvA, wConvB } = await spawnScopedPair(fixture.daemon.manager);
  await fixture.daemon.close();
  process.env.TELRA_HOST = "codex";
  t.after(() => {
    delete process.env.TELRA_HOST;
  });
  const { runtimeDir } = fixture;
  const daemon = await startDaemon({
    runtimeDir,
    acpCommand: process.execPath,
    acpArgs: [MOCK_ACP],
  });
  t.after(async () => {
    await daemon.close();
    await fixture.close();
  });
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
      call(7, "spawn_worker", "new", {
        prompt: "hello",
        mode: "read-only",
        conversation_id: wConvA.conversation_id,
      }),
      call(8, "spawn_worker", "other", { prompt: "hello", mode: "plan" }),
      call(9, "spawn_worker", "other", { prompt: "" }),
      call(10, "spawn_worker", "other", { prompt: " \t " }),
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
  assert.equal(result(7).structuredContent?.conversation_id, "new");
  assert.equal(daemon.manager.listWorkers("new")[0]?.mode, "read-only");
  assert.equal(result(8).isError, true);
  assert.equal(result(8).structuredContent, undefined);
  for (const id of [9, 10]) {
    assert.equal(result(id).isError, true);
    assert.match(result(id).content[0]?.text ?? "", /INVALID_INPUT.*prompt/);
    assert.equal(result(id).structuredContent, undefined);
  }
  assert.equal(daemon.manager.listWorkers("other").length, 0);
});
