import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";

const CONVERSATION_ID = "conv-retry";
const FAILURES_BEFORE_STALE = 3;
const ACTIVE_DELAY_MS = 400;
const IMMEDIATE_RETRY_COOLDOWN_MS = 5000;
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000, 30000];

type Harness = ReturnType<typeof createSidebarHarness>;

const polls = (harness: Harness) =>
  harness.postedMessages.filter(
    (m) => m.method === "tools/call" && (m.params as { name?: string }).name === "poll_events",
  );

const latestPollId = (harness: Harness) => {
  const id = polls(harness).at(-1)?.id;
  assert.ok(id);
  return id;
};

const succeed = async (harness: Harness) => {
  harness.respond(latestPollId(harness), {
    structuredContent: {
      conversation_id: CONVERSATION_ID,
      workers: [{ worker_id: "w-1", name: "reviewer", status: "running" }],
      active_worker_id: "w-1",
      events: [],
      pending_permissions: [],
      next_seq: 0,
    },
  });
  await harness.flush();
};

const fail = async (harness: Harness) => {
  harness.sendFromHost({
    jsonrpc: "2.0",
    id: latestPollId(harness),
    error: { code: -32000, message: "connection lost" },
  });
  await harness.flush();
};

const retryAndFail = async (harness: Harness) => {
  harness.runPollTimer();
  await harness.flush();
  await fail(harness);
};

const startHealthy = async () => {
  const harness = createSidebarHarness({ autoInit: true, conversationId: CONVERSATION_ID });
  await harness.flush();
  await succeed(harness);
  return harness;
};

const goStale = async () => {
  const harness = await startHealthy();
  for (let i = 0; i < FAILURES_BEFORE_STALE; i += 1) await retryAndFail(harness);
  return harness;
};

const warningText = (harness: Harness) =>
  (harness.getEl("warningsBar") as { textContent: string }).textContent;

describe("polling retry backoff", () => {
  it("keeps the normal cadence below the stale threshold", async () => {
    const harness = await startHealthy();
    for (let i = 1; i < FAILURES_BEFORE_STALE; i += 1) {
      await retryAndFail(harness);
      assert.deepEqual(harness.pendingPollDelays(), [ACTIVE_DELAY_MS]);
    }
  });

  it("doubles the retry delay up to the cap, then restores the cadence on success", async () => {
    const harness = await goStale();
    for (const delay of RETRY_DELAYS_MS) {
      assert.deepEqual(harness.pendingPollDelays(), [delay]);
      await retryAndFail(harness);
    }
    harness.runPollTimer();
    await harness.flush();
    await succeed(harness);
    assert.deepEqual(harness.pendingPollDelays(), [ACTIVE_DELAY_MS]);
    assert.equal(
      (harness.getEl("warningsBar") as { style: { display: string } }).style.display,
      "none",
    );
  });

  it("shows the retry attempt and suggests a reload only once the cap is reached", async () => {
    const harness = await goStale();
    for (let attempt = 1; attempt < RETRY_DELAYS_MS.indexOf(30000) + 1; attempt += 1) {
      assert.match(
        warningText(harness),
        new RegExp(`Retrying automatically \\(attempt ${attempt}\\)`),
      );
      assert.doesNotMatch(warningText(harness), /Close and reopen/);
      await retryAndFail(harness);
    }
    assert.match(warningText(harness), /\(attempt 6\)/);
    assert.match(warningText(harness), /Close and reopen the Telra side pane if this persists/);
  });
});

describe("immediate retry while stale", () => {
  const triggers: Array<[string, (harness: Harness) => void]> = [
    ["window focus", (h) => h.dispatchWindow("focus")],
    ["the pane becoming visible", (h) => h.dispatchDoc("visibilitychange")],
    [
      "a host context change",
      (h) =>
        h.sendFromHost({
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params: { theme: "light" },
        }),
    ],
  ];

  for (const [name, trigger] of triggers) {
    it(`polls on ${name}`, async () => {
      const harness = await goStale();
      const before = polls(harness).length;
      trigger(harness);
      await harness.flush();
      assert.equal(polls(harness).length, before + 1);
    });

    it(`adds no poll on ${name} while healthy`, async () => {
      const harness = await startHealthy();
      const before = polls(harness).length;
      trigger(harness);
      await harness.flush();
      assert.equal(polls(harness).length, before);
    });
  }

  it("ignores the pane being hidden", async () => {
    const harness = await goStale();
    const before = polls(harness).length;
    harness.setVisibility("hidden");
    harness.dispatchDoc("visibilitychange");
    await harness.flush();
    assert.equal(polls(harness).length, before);
  });
});

describe("bursts of immediate retry triggers", () => {
  const contextChange = (harness: Harness) =>
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: { theme: "light" },
    });

  it("sends one poll for a tab return and leaves the backoff where it was", async () => {
    const harness = await goStale();
    const before = polls(harness).length;
    harness.dispatchDoc("visibilitychange");
    harness.dispatchWindow("focus");
    await harness.flush();
    await fail(harness);
    assert.equal(polls(harness).length, before + 1);
    assert.deepEqual(harness.pendingPollDelays(), [RETRY_DELAYS_MS[0]]);
    assert.match(warningText(harness), /\(attempt 1\)/);
  });

  it("allows another immediate retry only after the cooldown", async (t) => {
    mock.timers.enable({ apis: ["Date"] });
    t.after(() => mock.timers.reset());
    const harness = await goStale();
    const before = polls(harness).length;
    const triggerAndFail = async () => {
      contextChange(harness);
      await harness.flush();
      await fail(harness);
    };
    for (let i = 0; i < 6; i += 1) await triggerAndFail();
    assert.equal(polls(harness).length, before + 1);
    mock.timers.tick(IMMEDIATE_RETRY_COOLDOWN_MS);
    await triggerAndFail();
    assert.equal(polls(harness).length, before + 2);
    assert.deepEqual(harness.pendingPollDelays(), [RETRY_DELAYS_MS[0]]);
  });

  it("retries at once in a new stale episode", async () => {
    const harness = await goStale();
    harness.dispatchWindow("focus");
    await harness.flush();
    await succeed(harness);
    for (let i = 0; i < FAILURES_BEFORE_STALE; i += 1) await retryAndFail(harness);
    const before = polls(harness).length;
    harness.dispatchWindow("focus");
    await harness.flush();
    assert.equal(polls(harness).length, before + 1);
  });
});
