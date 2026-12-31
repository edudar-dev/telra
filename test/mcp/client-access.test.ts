import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { declaresUiSupport } from "../../src/mcp/client-access.ts";
import { startDaemon } from "../../src/daemon.ts";
import { writeRuntimeInfo } from "../../src/daemon/runtime.ts";
import {
  MOCK_ACP,
  runMcpSession,
  UI_CAPABILITIES,
  waitForStatus,
} from "../helpers/worker-test-utils.ts";

const APP_ONLY = [
  "poll_events",
  "steer_worker",
  "interrupt_worker",
  "resolve_permission",
  "set_worker_config",
  "ack_main_messages",
];
const UNKNOWN_TOOL_CODE = -32602;
// The turn lasts as long as the worker's server takes to list processes, which it may
// spend up to 30 s on.
const HOST_MCP_TURN_TIMEOUT_MS = 45_000;
const SLOW_LISTING = new URL("../helpers/slow-process-listing.ts", import.meta.url).href;

interface Reply {
  id?: number;
  error?: { code: number };
  result?: {
    tools?: Array<{ name: string }>;
    resources?: unknown[];
    content?: Array<{ text: string }>;
    structuredContent?: { available_conversations?: unknown[] };
  };
}

function initialize(params: Record<string, unknown> = {}) {
  return { jsonrpc: "2.0", id: 1, method: "initialize", params };
}

function call(id: number, name: string, args: Record<string, unknown> = {}) {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } };
}

const LIST_TOOLS = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };

async function withDaemon(
  run: (daemon: Awaited<ReturnType<typeof startDaemon>>, runtimeDir: string) => Promise<void>,
): Promise<void> {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ca-"));
  const daemon = await startDaemon({
    runtimeDir,
    acpCommand: process.execPath,
    acpArgs: [MOCK_ACP],
    acpEnv: { ...process.env, TELRA_RUNTIME_DIR: runtimeDir },
    sandbox: false,
  });
  try {
    await run(daemon, runtimeDir);
  } finally {
    await daemon.close();
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
}

describe("UI support declaration", () => {
  it("requires the MCP Apps extension with the app MIME type", () => {
    assert.equal(declaresUiSupport({ capabilities: UI_CAPABILITIES }), true);
    for (const params of [
      {},
      { capabilities: { elicitation: {} } },
      { capabilities: { extensions: { "io.modelcontextprotocol/ui": {} } } },
      {
        capabilities: {
          extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html"] } },
        },
      },
    ]) {
      assert.equal(declaresUiSupport(params), false, JSON.stringify(params));
    }
  });
});

describe("app-only tools", () => {
  it("are neither listed nor callable without UI support", async () => {
    const replies = (await runMcpSession([
      initialize(),
      LIST_TOOLS,
      ...APP_ONLY.map((name, i) => call(10 + i, name)),
    ])) as Reply[];
    const names = replies.find((r) => r.id === 2)?.result?.tools?.map((t) => t.name) ?? [];
    assert.ok(names.includes("spawn_worker"));
    assert.deepEqual(
      names.filter((n) => APP_ONLY.includes(n)),
      [],
    );
    for (const [i, name] of APP_ONLY.entries()) {
      assert.equal(replies.find((r) => r.id === 10 + i)?.error?.code, UNKNOWN_TOOL_CODE, name);
    }
  });

  it("are listed for a client with UI support", async () => {
    const replies = (await runMcpSession([
      initialize({ capabilities: UI_CAPABILITIES }),
      LIST_TOOLS,
    ])) as Reply[];
    const names = replies.find((r) => r.id === 2)?.result?.tools?.map((t) => t.name) ?? [];
    for (const name of APP_ONLY) assert.ok(names.includes(name), name);
  });
});

describe("other conversations", () => {
  it("are kept out of model-visible results", async () => {
    await withDaemon(async (daemon, runtimeDir) => {
      await daemon.manager.spawnWorker({ conversation_id: "conv-other", prompt: "quick" });
      daemon.manager.recordPaneFocus("conv-other");
      const open = async (params: Record<string, unknown>) => {
        const replies = (await runMcpSession([initialize(params), call(2, "open_workers_pane")], {
          TELRA_RUNTIME_DIR: runtimeDir,
        })) as Reply[];
        const result = replies.find((r) => r.id === 2)?.result;
        assert.ok(result);
        return result;
      };

      const plain = await open({});
      assert.doesNotMatch(plain.content?.[0]?.text ?? "", /conv-other/);
      assert.doesNotMatch(JSON.stringify(plain), /conv-other/);

      // structuredContent reaches only the sidebar in a host that renders it.
      const host = await open({ capabilities: UI_CAPABILITIES });
      assert.doesNotMatch(host.content?.[0]?.text ?? "", /conv-other/);
      assert.equal(host.structuredContent?.available_conversations?.length, 1);
    });
  });
});

describe("a telra_workers server started by a worker", () => {
  it("serves nothing, even to a client declaring UI support", async () => {
    await withDaemon(async (daemon) => {
      const requests = [
        initialize({ capabilities: UI_CAPABILITIES }),
        LIST_TOOLS,
        { jsonrpc: "2.0", id: 3, method: "resources/list", params: {} },
        call(4, "spawn_worker", { prompt: "escape", mode: "always-proceed" }),
        call(5, "resolve_permission", { worker_id: "w", request_id: 1, decision: "allow" }),
      ];
      const probe = await daemon.manager.spawnWorker({
        conversation_id: "conv-probe",
        prompt: `[HOST_MCP:${JSON.stringify(requests)}]`,
      });
      await waitForStatus(daemon.manager, probe.worker_id, "idle", HOST_MCP_TURN_TIMEOUT_MS);
      const output = daemon.manager.getWorkerResult(probe.worker_id).final_message ?? "";
      const replies = JSON.parse(output) as Reply[];

      assert.deepEqual(replies.find((r) => r.id === 2)?.result?.tools, []);
      assert.deepEqual(replies.find((r) => r.id === 3)?.result?.resources, []);
      for (const id of [4, 5]) {
        assert.equal(replies.find((r) => r.id === id)?.error?.code, UNKNOWN_TOOL_CODE);
      }
      assert.equal(daemon.manager.listWorkers().length, 1);
    });
  });
});

describe("a telra_workers server on a machine slow to list processes", () => {
  it("keeps its tools when no worker started it", async () => {
    await withDaemon(async (daemon, runtimeDir) => {
      // Only a running agent makes the server list processes to compare them with it.
      await daemon.manager.spawnWorker({ conversation_id: "conv-slow", prompt: "quick" });
      const replies = (await runMcpSession([initialize(), LIST_TOOLS], {
        TELRA_RUNTIME_DIR: runtimeDir,
        NODE_OPTIONS: `--import ${SLOW_LISTING}`,
      })) as Reply[];
      const names = replies.find((r) => r.id === 2)?.result?.tools?.map((t) => t.name) ?? [];
      assert.ok(names.includes("spawn_worker"), JSON.stringify(names));
    });
  });
});

describe("a telra_workers server that cannot read acp_pid", () => {
  /** A live "daemon" above this test run, answering every health check the same way. */
  async function toolNamesAgainst(status: number): Promise<string[]> {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ca-"));
    const server = http.createServer((_req, res) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: status === 200 }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      writeRuntimeInfo(
        {
          transport: "tcp",
          host: "127.0.0.1",
          port: (server.address() as AddressInfo).port,
          token: "stub",
          pid: process.pid,
          startedAt: new Date().toISOString(),
          processPerSession: false,
        },
        runtimeDir,
      );
      const replies = (await runMcpSession([initialize(), LIST_TOOLS], {
        TELRA_RUNTIME_DIR: runtimeDir,
      })) as Reply[];
      const tools = replies.find((r) => r.id === 2)?.result?.tools;
      assert.ok(tools);
      return tools.map((t) => t.name);
    } finally {
      server.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  }

  it("checks the whole of a daemon from before acp_pid", async () => {
    assert.deepEqual(await toolNamesAgainst(200), []);
  });

  it("serves nothing when the health check fails", async () => {
    assert.deepEqual(await toolNamesAgainst(500), []);
  });
});
