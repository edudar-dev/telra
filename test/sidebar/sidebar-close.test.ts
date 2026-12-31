import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSidebarHarness, pollPayload, pollWorker } from "../helpers/sidebar-harness.ts";

interface FakeElement {
  className: string;
  dataset: Record<string, string>;
  children: FakeElement[];
  getAttribute: (name: string) => string | null;
  onclick?: (event: { stopPropagation: () => void }) => void;
}

// Built per reply: the harness passes replies by reference and the sidebar mutates them.
const openPoll = () =>
  pollPayload("conv-close", {
    workers: [pollWorker("w-1", "alpha"), pollWorker("w-2", "beta")],
    active_worker_id: "w-1",
    next_seq: 1,
  });

async function openSidebar() {
  const harness = createSidebarHarness({ autoInit: true });
  await harness.flush();
  // The first reply only attaches the conversation; the follow-up poll brings its workers.
  await harness.answerPoll(openPoll());
  await harness.answerPoll(openPoll());

  const tabs = () => (harness.getEl("switcher") as unknown as FakeElement).children;
  const tabIds = () => tabs().map((tab) => tab.dataset.workerId);
  const closeButton = (workerId: string) => {
    const tab = tabs().find((t) => t.dataset.workerId === workerId);
    const button = tab?.children.find((c) => c.className === "pill-close");
    assert.ok(tab && button, `expected a close button for ${workerId}`);
    return { tab, button };
  };
  const clickClose = async (workerId: string) => {
    closeButton(workerId).button.onclick?.({ stopPropagation: () => {} });
    await harness.flush();
  };
  const onlyCloseCall = () => {
    const [call, ...rest] = harness.toolCalls("close_worker");
    assert.ok(call, "expected a close_worker call");
    assert.equal(rest.length, 0, "expected a single close_worker call");
    return call;
  };
  return { harness, tabIds, closeButton, clickClose, onlyCloseCall };
}

describe("closing a worker from its tab", () => {
  it("marks the tab as closing before the server replies", async () => {
    const { closeButton, clickClose } = await openSidebar();

    await clickClose("w-2");

    const { tab, button } = closeButton("w-2");
    assert.match(tab.className, /\bclosing\b/);
    assert.equal(button.getAttribute("aria-disabled"), "true");
    assert.equal(button.getAttribute("aria-label"), "Closing beta");
    assert.equal(closeButton("w-1").button.getAttribute("aria-disabled"), null);
  });

  it("sends one close_worker call for repeated clicks", async () => {
    const { clickClose, onlyCloseCall } = await openSidebar();

    await clickClose("w-2");
    await clickClose("w-2");

    onlyCloseCall();
  });

  it("restores the close button when the close fails", async () => {
    const { harness, closeButton, clickClose, onlyCloseCall } = await openSidebar();
    await clickClose("w-2");

    harness.respond(onlyCloseCall().id, { isError: true, content: [] });
    await harness.flush();

    const { tab, button } = closeButton("w-2");
    assert.doesNotMatch(tab.className, /\bclosing\b/);
    assert.equal(button.getAttribute("aria-disabled"), null);
    assert.equal(button.getAttribute("aria-label"), "Close beta");
  });

  it("keeps the tab removed when an older poll still lists the worker", async () => {
    const { harness, tabIds, clickClose, onlyCloseCall } = await openSidebar();
    harness.runPollTimer();
    await harness.flush();
    await clickClose("w-2");
    harness.respond(onlyCloseCall().id, { content: [{ type: "text", text: "ok" }] });
    await harness.flush();
    assert.deepEqual(tabIds(), ["w-1"]);

    await harness.answerPoll(openPoll());

    assert.deepEqual(tabIds(), ["w-1"]);
  });
});
