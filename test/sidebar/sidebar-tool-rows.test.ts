import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";

describe("sidebar tool rows", () => {
  it("updates existing tool rows in place by tool_call_id while preserving order and fallback keys", async () => {
    const harness = createSidebarHarness();
    await harness.answerInit();

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-tool-dedupe",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "running",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 6,
            },
          ],
          active_worker_id: "w-1",
          events: [
            {
              seq: 1,
              ts: "2026-12-27T12:00:00.000Z",
              type: "tool_call",
              tool_call_id: "tc-1",
              title: "rolane as reviewer submit-review --dry-run",
              status: "in_progress",
              raw_input: { cmd: "submit-review" },
            },
            {
              seq: 2,
              ts: "2026-12-27T12:00:00.200Z",
              type: "tool_call",
              tool_call_id: "tc-2",
              title: "rolane status",
              status: "completed",
            },
            {
              // Interleaved update omits a richer title (falls back to tool_call_id)
              seq: 3,
              ts: "2026-12-27T12:00:01.000Z",
              type: "tool_call_update",
              tool_call_id: "tc-1",
              title: "tc-1",
              status: "completed",
              raw_output: { ok: true },
            },
            {
              // Missing tool_call_id events should remain distinct
              seq: 4,
              ts: "2026-12-27T12:00:02.000Z",
              type: "tool_call",
              tool_call_id: "",
              title: "anonymous step A",
              status: "in_progress",
            },
            {
              seq: 5,
              ts: "2026-12-27T12:00:03.000Z",
              type: "tool_call_update",
              tool_call_id: "",
              title: "anonymous step B",
              status: "completed",
            },
          ],
          pending_permissions: [],
          next_seq: 5,
        },
      },
    });

    const stream = harness.elementsById.get("stream") as {
      children: Array<{
        className: string;
        children: Array<{
          children: Array<{ className: string; innerHTML: string }>;
        }>;
      }>;
    };
    const rootChildren = stream.children ?? [];
    assert.equal(rootChildren.length, 1);
    const workGroupBody = rootChildren[0]?.children[1];
    const rows = workGroupBody?.children ?? [];
    assert.equal(rows.length, 4);

    // Row 0: tc-1 updated in place with preserved title, 1s completed, and raw_output
    assert.match(rows[0]?.innerHTML ?? "", /rolane as reviewer submit-review --dry-run/);
    assert.match(rows[0]?.innerHTML ?? "", /<span class="tool-timer">1s<\/span>/);
    assert.match(rows[0]?.innerHTML ?? "", /<span class="tool-status">completed<\/span>/);
    assert.match(rows[0]?.innerHTML ?? "", /&quot;ok&quot;: true/);
    assert.doesNotMatch(rows[0]?.innerHTML ?? "", /in_progress/);

    // Row 1: interleaved tc-2 stays second
    assert.match(rows[1]?.innerHTML ?? "", /rolane status/);

    // Rows 2-3: empty tool_call_id events are not collapsed
    assert.match(rows[2]?.innerHTML ?? "", /anonymous step A/);
    assert.match(rows[3]?.innerHTML ?? "", /anonymous step B/);

    // Update arriving after an assistant_chunk updates the earlier row without creating an empty work group
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-tool-dedupe",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 7,
            },
          ],
          active_worker_id: "w-1",
          events: [
            { seq: 6, ts: "2026-12-27T12:00:04.000Z", type: "assistant_chunk", text: "Done." },
            {
              seq: 7,
              ts: "2026-12-27T12:00:05.000Z",
              type: "tool_call_update",
              tool_call_id: "tc-2",
              title: "rolane status",
              status: "failed",
            },
          ],
          pending_permissions: [],
          next_seq: 7,
        },
      },
    });

    const updatedRoot = stream.children ?? [];
    assert.equal(updatedRoot.length, 3); // work-group, assistant message, footer; no empty trailing group
    assert.equal(updatedRoot[1]?.className, "msg-assistant md");
    assert.equal(updatedRoot[2]?.className, "msg-footer from-assistant latest");
    const updatedRows = updatedRoot[0]?.children[1]?.children ?? [];
    assert.equal(updatedRows.length, 4);
    assert.match(updatedRows[1]?.innerHTML ?? "", /<span class="tool-status">failed<\/span>/);
  });

  it("preserves raw_input when a tool_call_update omits raw_output", async () => {
    const harness = createSidebarHarness();
    await harness.answerInit();

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-tool-input",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 2,
            },
          ],
          active_worker_id: "w-1",
          events: [
            {
              seq: 1,
              ts: "2026-12-27T12:00:00.000Z",
              type: "tool_call",
              tool_call_id: "tc-inp",
              title: "run check",
              status: "in_progress",
              raw_input: { command: "npm test" },
            },
            {
              seq: 2,
              ts: "2026-12-27T12:00:02.000Z",
              type: "tool_call_update",
              tool_call_id: "tc-inp",
              title: "run check",
              status: "completed",
            },
          ],
          pending_permissions: [],
          next_seq: 2,
        },
      },
    });

    const stream = harness.elementsById.get("stream") as {
      children: Array<{
        children: Array<{
          children: Array<{ innerHTML: string }>;
        }>;
      }>;
    };
    const rows = stream.children[0]?.children[1]?.children ?? [];
    assert.equal(rows.length, 1);
    assert.match(rows[0]?.innerHTML ?? "", /<span class="tool-status">completed<\/span>/);
    assert.match(rows[0]?.innerHTML ?? "", /npm test/);
  });

  it("does not split active thought or assistant blocks when updating an existing tool row in place", async () => {
    const harness = createSidebarHarness();
    await harness.answerInit();

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-tool-no-split",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "running",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 8,
            },
          ],
          active_worker_id: "w-1",
          events: [
            {
              seq: 1,
              ts: "2026-12-27T12:00:00.000Z",
              type: "tool_call",
              tool_call_id: "tc-a",
              title: "run alpha",
              status: "in_progress",
            },
            {
              seq: 2,
              ts: "2026-12-27T12:00:00.500Z",
              type: "tool_call",
              tool_call_id: "tc-b",
              title: "run beta",
              status: "in_progress",
            },
            {
              seq: 3,
              ts: "2026-12-27T12:00:01.000Z",
              type: "thought_chunk",
              text: "Checking ",
            },
            {
              seq: 4,
              ts: "2026-12-27T12:00:01.200Z",
              type: "tool_call_update",
              tool_call_id: "tc-a",
              title: "run alpha",
              status: "completed",
            },
            {
              seq: 5,
              ts: "2026-12-27T12:00:01.500Z",
              type: "thought_chunk",
              text: "results.",
            },
            {
              seq: 6,
              ts: "2026-12-27T12:00:02.000Z",
              type: "assistant_chunk",
              text: "First part ",
            },
            {
              seq: 7,
              ts: "2026-12-27T12:00:02.500Z",
              type: "tool_call_update",
              tool_call_id: "tc-b",
              title: "run beta",
              status: "completed",
            },
            {
              seq: 8,
              ts: "2026-12-27T12:00:03.000Z",
              type: "assistant_chunk",
              text: "second part.",
            },
          ],
          pending_permissions: [],
          next_seq: 8,
        },
      },
    });

    const stream = harness.elementsById.get("stream") as {
      children: Array<{
        className: string;
        innerHTML: string;
        children: Array<{
          children: Array<{ className: string; innerHTML: string }>;
        }>;
      }>;
    };
    const rootChildren = stream.children ?? [];
    assert.equal(rootChildren.length, 3); // 1 work-group + 1 assistant message and its footer
    assert.equal(rootChildren[0]?.className, "work-group");
    assert.equal(rootChildren[1]?.className, "msg-assistant md");
    assert.match(rootChildren[1]?.innerHTML ?? "", /First part second part\./);

    const groupChildren = rootChildren[0]?.children[1]?.children ?? [];
    assert.equal(groupChildren.length, 3); // tc-a, tc-b, 1 merged thought block
    assert.equal(groupChildren[0]?.className, "tool");
    assert.match(groupChildren[0]?.innerHTML ?? "", /run alpha/);
    assert.match(groupChildren[0]?.innerHTML ?? "", /<span class="tool-status">completed<\/span>/);
    assert.equal(groupChildren[1]?.className, "tool");
    assert.match(groupChildren[1]?.innerHTML ?? "", /run beta/);
    assert.match(groupChildren[1]?.innerHTML ?? "", /<span class="tool-status">completed<\/span>/);
    assert.equal(groupChildren[2]?.className, "thought");
    assert.match(groupChildren[2]?.innerHTML ?? "", /Checking results\./);
  });
});
