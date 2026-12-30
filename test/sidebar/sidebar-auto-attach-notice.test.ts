import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSidebarHarness, pollPayload, pollWorker } from "../helpers/sidebar-harness.ts";

type FakeEl = {
  style: Record<string, string>;
  textContent: string;
  hidden: boolean;
  dispatch: (type: string) => void;
};

async function mountUnscoped() {
  const harness = createSidebarHarness();
  await harness.answerInit();
  await harness.answerPoll(pollPayload(null, { focus_seq: 1 }));
  const el = (id: string) => harness.getEl(id) as unknown as FakeEl;
  return {
    harness,
    bar: el("warningsBar"),
    text: el("warningsText"),
    dismiss: el("autoAttachDismissBtn"),
    switchBtn: el("switchConvBtn"),
    topbar: el("topbar"),
  };
}

type Mounted = Awaited<ReturnType<typeof mountUnscoped>>;

/** A new focus event makes the unscoped sidebar bind to the conversation as "auto". */
async function autoAttach(
  { harness }: Mounted,
  conversationId: string,
  focusSeq: number,
  overrides: Record<string, unknown> = {},
) {
  harness.sendToolResult(
    pollPayload(null, {
      focus_seq: focusSeq,
      focus_conversation_id: conversationId,
      available_conversations: [{ conversation_id: conversationId }],
    }),
  );
  await harness.flush();
  await harness.answerPoll(pollPayload(conversationId, overrides));
}

const workerWithWarning = {
  workers: [pollWorker("w-1", "rev", { warnings: ["Effort downgraded"] })],
  active_worker_id: "w-1",
};

describe("auto-attach notice dismissal", () => {
  it("offers a dismiss button that hides the notice but keeps the scope and Switch", async () => {
    const ui = await mountUnscoped();
    await autoAttach(ui, "conv-a", 2);
    assert.match(ui.text.textContent, /Auto-attached to conv-a/);
    assert.equal(ui.dismiss.hidden, false);

    ui.dismiss.dispatch("click");

    assert.equal(ui.bar.style.display, "none");
    assert.equal(ui.switchBtn.style.display, "inline-flex");
    assert.equal(ui.topbar.style.display, "");

    ui.harness.runPollTimer();
    await ui.harness.flush();
    const poll = await ui.harness.answerPoll(pollPayload("conv-a"));
    assert.equal(poll.params.arguments.conversation_id, "conv-a");
    assert.equal(ui.bar.style.display, "none");
  });

  it("keeps worker warnings visible without a dismiss button", async () => {
    const ui = await mountUnscoped();
    await autoAttach(ui, "conv-a", 2, workerWithWarning);

    ui.dismiss.dispatch("click");

    assert.equal(ui.bar.style.display, "block");
    assert.equal(ui.text.textContent, "Effort downgraded");
    assert.equal(ui.dismiss.hidden, true);
  });

  it("shows the notice again after switching and auto-attaching elsewhere", async () => {
    const ui = await mountUnscoped();
    await autoAttach(ui, "conv-a", 2);
    ui.dismiss.dispatch("click");

    ui.switchBtn.dispatch("click");
    await ui.harness.flush();
    await ui.harness.answerPoll(pollPayload(null, { focus_seq: 2 }));
    await autoAttach(ui, "conv-b", 3);

    assert.match(ui.text.textContent, /Auto-attached to conv-b/);
    assert.equal(ui.dismiss.hidden, false);
  });

  it("offers no dismiss button while polling is disconnected", async () => {
    const ui = await mountUnscoped();
    await autoAttach(ui, "conv-a", 2);

    for (let failure = 0; failure < 5; failure += 1) {
      ui.harness.runPollTimer();
      await ui.harness.flush();
      const poll = ui.harness.toolCalls("poll_events").at(-1);
      assert.ok(poll);
      ui.harness.sendFromHost({ jsonrpc: "2.0", id: poll.id, error: { message: "boom" } });
      await ui.harness.flush();
    }

    assert.match(ui.text.textContent, /Polling disconnected/);
    assert.equal(ui.dismiss.hidden, true);
  });
});
