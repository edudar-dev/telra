import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  jsonByteLength,
  truncateEventFields,
  truncateUtf8String,
} from "../../src/workers/event-limits.ts";
import { MAX_EVENT_FIELD_BYTES } from "../../src/types.ts";
import { emitMockSessionUpdate } from "../helpers/session-update.ts";
import { createManager, waitForStatus } from "../helpers/worker-test-utils.ts";

describe("oversized event fields (#151)", () => {
  it("truncates oversized string, object, diff, and JSON-escaped payloads with visible markers and intact surrogates", () => {
    const hugeStr = `${"a".repeat(MAX_EVENT_FIELD_BYTES)}🚀${"b".repeat(MAX_EVENT_FIELD_BYTES)}`;
    const truncatedStr = truncateUtf8String(hugeStr, 512, { jsonEncoded: true });
    assert.ok(jsonByteLength(truncatedStr) <= 512);
    assert.match(truncatedStr, /\.\.\. \[truncated \d+ bytes\]/);
    assert.equal(truncatedStr.includes("\uFFFD"), false);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(truncatedStr));

    // Quotes and newlines expand when JSON-encoded; budget must still hold.
    const quoted = '"\n\\'.repeat(20_000);
    const truncatedQuoted = truncateUtf8String(quoted, 1024, { jsonEncoded: true });
    assert.ok(jsonByteLength(truncatedQuoted) <= 1024);
    assert.match(truncatedQuoted, /\.\.\. \[truncated \d+ bytes\]/);

    // Surrogate pair right at tail boundary.
    const tailStr = `start-${"🚀".repeat(500)}-end`;
    const truncatedTail = truncateUtf8String(tailStr, 256, { jsonEncoded: true, keepTail: true });
    assert.ok(jsonByteLength(truncatedTail) <= 256);
    assert.match(truncatedTail, /\.\.\. \[truncated \d+ bytes\]/);
    assert.ok(truncatedTail.endsWith("-end"));
    assert.ok(!/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(truncatedTail));

    // Object raw_output & diff event fields.
    const event = truncateEventFields({
      type: "tool_call",
      tool_call_id: "tc-big",
      title: "Huge command",
      status: "completed",
      raw_output: { stdout: "z".repeat(MAX_EVENT_FIELD_BYTES * 3) },
      old_text: "old\n".repeat(MAX_EVENT_FIELD_BYTES),
      new_text: "new\n".repeat(MAX_EVENT_FIELD_BYTES),
    });
    const out = event.raw_output as {
      _truncated?: boolean;
      original_bytes?: number;
      preview?: string;
    };
    assert.equal(out._truncated, true);
    assert.ok((out.original_bytes ?? 0) > MAX_EVENT_FIELD_BYTES);
    assert.match(out.preview ?? "", /\.\.\. \[truncated \d+ bytes\]/);
    assert.ok(jsonByteLength(event.raw_output) <= MAX_EVENT_FIELD_BYTES);
    assert.match(event.old_text ?? "", /\.\.\. \[truncated \d+ bytes\]/);
    assert.match(event.new_text ?? "", /\.\.\. \[truncated \d+ bytes\]/);
  });

  it("truncates bulky fields as events are recorded", async () => {
    const manager = createManager({ enableLoopbackMcp: false });
    try {
      const spawned = await manager.spawnWorker({
        conversation_id: "conv-trunc",
        name: "noisy",
        prompt: "ready",
      });
      await waitForStatus(manager, spawned.worker_id, "idle");
      const sessionId = manager.listWorkers("conv-trunc")[0]?.session_id;
      assert.ok(sessionId);
      emitMockSessionUpdate(manager, sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-big",
        title: "Huge output",
        status: "completed",
        rawOutput: "o".repeat(MAX_EVENT_FIELD_BYTES * 4),
      });
      const events = manager.pollEvents(spawned.worker_id, 0, "conv-trunc").events;
      const recorded = events.find((e) => e.tool_call_id === "tc-big");
      assert.ok(jsonByteLength(recorded?.raw_output) <= MAX_EVENT_FIELD_BYTES);
      assert.match(String(recorded?.raw_output), /\.\.\. \[truncated \d+ bytes\]/);
    } finally {
      await manager.shutdown();
    }
  });
});
