import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TELRA_BUS_TOOLS } from "../../src/bus/bus-tools.ts";
import type { ToolAnnotations } from "../../src/mcp/mcp-schema.ts";
import { TOOLS } from "../../src/mcp/mcp-tools.ts";

function hints(
  readOnlyHint: boolean,
  destructiveHint: boolean,
  idempotentHint: boolean,
  openWorldHint: boolean,
): ToolAnnotations {
  return { readOnlyHint, destructiveHint, idempotentHint, openWorldHint };
}

const READS = hints(true, false, true, false);
/** Hands a prompt or an approval to an agent, which may then do anything its mode allows. */
const DRIVES_AGENT = hints(false, true, false, true);
const REMOVES = hints(false, true, true, false);

const WORKERS_HINTS: Record<string, ToolAnnotations> = {
  spawn_worker: DRIVES_AGENT,
  follow_up_worker: DRIVES_AGENT,
  list_workers: READS,
  get_worker_result: READS,
  close_worker: REMOVES,
  open_workers_pane: hints(false, false, false, false),
  // Remembers the active worker, so it is not read-only.
  poll_events: hints(false, false, true, false),
  steer_worker: DRIVES_AGENT,
  interrupt_worker: DRIVES_AGENT,
  resolve_permission: DRIVES_AGENT,
  set_worker_config: hints(false, true, false, false),
  ack_main_messages: REMOVES,
};

const BUS_HINTS: Record<string, ToolAnnotations> = {
  post_message: DRIVES_AGENT,
  spawn_worker: DRIVES_AGENT,
  follow_up_worker: DRIVES_AGENT,
  get_worker_result: READS,
  list_workers: READS,
  wait_for_workers: READS,
  close_worker: REMOVES,
};

for (const [server, tools, expected] of [
  ["telra_workers", TOOLS, WORKERS_HINTS],
  ["telra_bus", TELRA_BUS_TOOLS, BUS_HINTS],
] as const) {
  describe(`${server} tool metadata`, () => {
    it("annotates every tool", () => {
      assert.deepEqual(
        Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations])),
        expected,
      );
    });

    it("describes every parameter", () => {
      const undescribed = tools.flatMap((tool) =>
        Object.entries(tool.inputSchema.properties)
          .filter(([, property]) => !property.description)
          .map(([name]) => `${tool.name}.${name}`),
      );
      assert.deepEqual(undescribed, []);
    });
  });
}
