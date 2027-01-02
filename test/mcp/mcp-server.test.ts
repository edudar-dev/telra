import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startTestDaemon } from "../helpers/daemon-test-utils.ts";
import { runMcpSession, UI_CAPABILITIES } from "../helpers/worker-test-utils.ts";

describe("MCP protocol version negotiation", () => {
  for (const [requested, expected] of [
    ["2024-11-05", "2024-11-05"],
    ["2025-03-26", "2025-03-26"],
    ["2025-06-18", "2025-06-18"],
    ["2025-11-25", "2025-11-25"],
    ["1900-01-01", "2025-11-25"],
    ["2026-07-28", "2025-11-25"],
    [123, "2025-11-25"],
    [undefined, "2025-11-25"],
  ] as const) {
    it(`negotiates ${expected} for ${String(requested)}`, async () => {
      const params = requested === undefined ? {} : { protocolVersion: requested };
      const [response] = await runMcpSession([
        { jsonrpc: "2.0", id: 1, method: "initialize", params },
      ]);
      const result = response?.result as { protocolVersion?: string } | undefined;
      assert.equal(result?.protocolVersion, expected);
    });
  }
});

describe("MCP server metadata & visibility split", () => {
  it("exposes aux_pane entrypoints without global and splits app-only tools", async () => {
    const responses = await runMcpSession([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: UI_CAPABILITIES },
      },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 4, method: "resources/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "resources/read",
        params: { uri: "ui://telra/sidebar.html" },
      },
    ]);

    interface McpToolEntry {
      name: string;
      _meta?: {
        ui?: {
          resourceUri?: string;
          visibility?: string[];
        };
        "com.google.antigravity/ui"?: {
          entrypoints?: Array<{
            type?: string;
            title?: string;
            tabKey?: string;
          }>;
        };
      };
    }

    const toolsResult = responses.find((r) => r.id === 2)?.result as
      | { tools?: McpToolEntry[] }
      | undefined;
    const toolsList = toolsResult?.tools ?? [];
    const byName = new Map(toolsList.map((t) => [t.name, t]));

    for (const modelTool of [
      "spawn_worker",
      "follow_up_worker",
      "list_workers",
      "get_worker_result",
      "close_worker",
      "open_workers_pane",
    ]) {
      const tool = byName.get(modelTool);
      assert.ok(tool, `missing model tool ${modelTool}`);
      const vis = tool._meta?.ui?.visibility;
      assert.notDeepEqual(vis, ["app"]);
    }

    for (const appTool of [
      "poll_events",
      "steer_worker",
      "interrupt_worker",
      "resolve_permission",
      "set_worker_config",
      "ack_main_messages",
    ]) {
      const tool = byName.get(appTool);
      assert.ok(tool, `missing app-only tool ${appTool}`);
      assert.deepEqual(tool._meta?.ui?.visibility, ["app"]);
    }

    for (const paneTool of ["spawn_worker", "open_workers_pane"]) {
      assert.equal(Object.hasOwn(byName.get(paneTool) ?? {}, "icons"), false);
      const meta = byName.get(paneTool)?._meta;
      assert.equal(meta?.ui?.resourceUri, "ui://telra/sidebar.html");
      const entrypoints = meta?.["com.google.antigravity/ui"]?.entrypoints ?? [];
      assert.equal(entrypoints.length, 1);
      assert.equal(entrypoints[0]?.type, "aux_pane");
      assert.equal(entrypoints[0]?.title, "Telra");
      assert.equal(entrypoints[0]?.tabKey, "resourceUri");
    }

    const listResult = responses.find((r) => r.id === 4)?.result as
      | {
          resources?: Array<{
            uri?: string;
            _meta?: { ui?: { csp?: { resourceDomains?: string[] } } };
          }>;
        }
      | undefined;
    const listedSidebar = listResult?.resources?.find((r) => r.uri === "ui://telra/sidebar.html");
    assert.deepEqual(listedSidebar?._meta?.ui?.csp?.resourceDomains, [
      "https://fonts.googleapis.com",
      "https://fonts.gstatic.com",
    ]);

    const readResult = responses.find((r) => r.id === 3)?.result as
      | {
          contents?: Array<{
            mimeType?: string;
            text?: string;
            _meta?: { ui?: { csp?: { resourceDomains?: string[] } } };
          }>;
        }
      | undefined;
    const resRead = readResult?.contents?.[0];
    assert.equal(resRead?.mimeType, "text/html;profile=mcp-app");
    assert.ok(resRead?.text?.includes("poll_events"));
    assert.deepEqual(resRead?._meta?.ui?.csp?.resourceDomains, [
      "https://fonts.googleapis.com",
      "https://fonts.gstatic.com",
    ]);
  });
});

describe("daemon pane focus", () => {
  it("open_workers_pane and spawn_worker bump focus_seq on unscoped polls", async () => {
    const { daemon, runtimeDir, close } = await startTestDaemon();
    try {
      const initialUnscoped = daemon.manager.pollEvents(undefined, 0, "");
      assert.equal(initialUnscoped.focus_seq, 0);
      assert.equal(initialUnscoped.focus_conversation_id, null);
      const initialScoped = daemon.manager.pollEvents(undefined, 0, "conv-ctl-a");
      assert.equal(initialScoped.focus_seq, undefined);
      assert.equal(initialScoped.focus_conversation_id, undefined);

      const focusResponses = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2024-11-05" },
          },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "open_workers_pane",
              arguments: {},
            },
          },
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "open_workers_pane",
              arguments: { conversation_id: "conv-ctl-a" },
            },
          },
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "spawn_worker",
              arguments: { conversation_id: "conv-ctl-b", name: "focus-b", prompt: "quick-focus" },
            },
          },
        ],
        { TELRA_RUNTIME_DIR: runtimeDir },
      );
      assert.ok(focusResponses.find((r) => r.id === 2));
      assert.ok(focusResponses.find((r) => r.id === 3));
      assert.ok(focusResponses.find((r) => r.id === 4));

      const afterFocus = daemon.manager.pollEvents(undefined, 0, "");
      assert.equal(afterFocus.focus_seq, 2);
      assert.equal(afterFocus.focus_conversation_id, "conv-ctl-b");

      daemon.manager.closeConversation("conv-ctl-b");
      const afterArchive = daemon.manager.pollEvents(undefined, 0, "");
      assert.equal(afterArchive.focus_seq, 2);
      assert.equal(afterArchive.focus_conversation_id, null);
    } finally {
      await close();
    }
  });
});
