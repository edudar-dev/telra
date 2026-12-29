import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { boundWorkerResultPayload, measureToolResultBytes } from "../src/event-limits.ts";
import { MAX_TOOL_RESULT_BYTES, type WorkerResultPayload } from "../src/types.ts";

describe("get_worker_result size (#151)", () => {
  it("bounds get_worker_result below MAX_TOOL_RESULT_BYTES when final_message or tool_summary is huge", () => {
    const bigPayload: WorkerResultPayload = {
      worker_id: "w-1",
      conversation_id: "conv-1",
      depth: 0,
      name: "big-result",
      status: "idle",
      model: "gemini-helium",
      thought_level: "high",
      mode: "auto",
      final_message: "line\n".repeat(200_000),
      modified_files: ["a.ts"],
      tool_summary: Array.from({ length: 4000 }, (_, i) => ({
        tool_call_id: `tc-${i}`,
        title: `Run step ${i} with some extra description text`,
        status: "completed",
      })),
      warnings: [],
      last_seq: 4000,
      main_messages: [],
    };

    const bounded = boundWorkerResultPayload(bigPayload, MAX_TOOL_RESULT_BYTES);
    assert.ok(measureToolResultBytes(bounded) <= MAX_TOOL_RESULT_BYTES);
    assert.match(bounded.final_message, /\.\.\. \[truncated \d+ bytes\]/);
    assert.equal(bounded.tool_summary.at(-1)?.tool_call_id, "_truncated");
  });
});
