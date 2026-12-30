import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSidebarHarness, pollPayload, pollWorker } from "../helpers/sidebar-harness.ts";

type FakeNode = {
  tagName: string;
  className: string;
  textContent: string;
  children: FakeNode[];
  getAttribute: (name: string) => string | null;
};

async function renderFooters(events: Array<Record<string, unknown>>): Promise<FakeNode[]> {
  const harness = createSidebarHarness();
  await harness.answerInit();
  harness.sendToolResult(
    pollPayload("conv-footer", {
      workers: [pollWorker("w-1", "worker-1")],
      active_worker_id: "w-1",
      events,
      next_seq: events.length,
    }),
  );
  await harness.flush();
  const stream = harness.getEl("stream") as unknown as FakeNode;
  const rows = stream.children.flatMap((child) =>
    child.tagName === "FRAGMENT" ? child.children : [child],
  );
  return rows.filter((row) => row.className.startsWith("msg-footer"));
}

const FIRST_TS = "2026-12-27T11:00:00.000Z";
const LAST_TS = "2026-12-27T11:05:00.000Z";

const tags = (footer: FakeNode) => footer.children.map((child) => child.tagName);
const part = (footer: FakeNode, tag: string) => {
  const found = footer.children.find((child) => child.tagName === tag);
  assert.ok(found, `expected ${tag} in footer`);
  return found;
};

describe("sidebar message footers", () => {
  it("orders age before copy for prompts and after it for responses", async () => {
    const [prompt, response] = await renderFooters([
      { seq: 1, ts: FIRST_TS, type: "user_prompt", text: "Fix *it*" },
      { seq: 2, ts: FIRST_TS, type: "assistant_chunk", text: "**Done" },
      { seq: 3, ts: LAST_TS, type: "assistant_chunk", text: "**" },
    ]);
    assert.ok(prompt && response);

    assert.equal(prompt.className, "msg-footer from-user");
    assert.deepEqual(tags(prompt), ["TIME", "BUTTON"]);
    assert.equal(part(prompt, "TIME").getAttribute("data-rel-ts"), FIRST_TS);
    assert.match(part(prompt, "TIME").textContent, / ago$/);
    assert.equal(part(prompt, "BUTTON").getAttribute("data-copy-text"), "Fix *it*");
    assert.equal(part(prompt, "BUTTON").getAttribute("aria-label"), "Copy prompt");

    assert.equal(response.className, "msg-footer from-assistant latest");
    assert.deepEqual(tags(response), ["BUTTON", "TIME"]);
    assert.equal(part(response, "TIME").getAttribute("data-rel-ts"), LAST_TS);
    assert.equal(part(response, "BUTTON").getAttribute("data-copy-text"), "**Done**");
    assert.equal(part(response, "BUTTON").getAttribute("aria-label"), "Copy response");
  });

  it("leaves out the age when the event has no usable timestamp", async () => {
    const footers = await renderFooters([
      { seq: 1, type: "user_prompt", text: "No time" },
      { seq: 2, ts: "not a date", type: "assistant_chunk", text: "Nor here" },
    ]);

    assert.deepEqual(footers.map(tags), [["BUTTON"], ["BUTTON"]]);
  });

  it("marks only the latest response's footer to stay visible", async () => {
    const footers = await renderFooters([
      { seq: 1, ts: FIRST_TS, type: "assistant_chunk", text: "First" },
      { seq: 2, ts: FIRST_TS, type: "user_prompt", text: "Again" },
      { seq: 3, ts: LAST_TS, type: "assistant_chunk", text: "Second" },
      { seq: 4, ts: LAST_TS, type: "user_prompt", text: "More" },
    ]);

    assert.deepEqual(
      footers.map((footer) => footer.className),
      [
        "msg-footer from-assistant",
        "msg-footer from-user",
        "msg-footer from-assistant latest",
        "msg-footer from-user",
      ],
    );
  });

  it("adds no footer to other stream entries", async () => {
    const footers = await renderFooters([
      { seq: 1, ts: FIRST_TS, type: "user_steer", text: "steer", status: "applied" },
      { seq: 2, ts: FIRST_TS, type: "error", text: "boom" },
    ]);

    assert.deepEqual(footers, []);
  });
});
