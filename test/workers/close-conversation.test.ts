import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkerStatus, WorkerSummary } from "../../src/types.ts";
import { createManager, delay, waitForStatus } from "../helpers/worker-test-utils.ts";

describe("WorkerManager.closeConversation", () => {
  it("closes and removes top-level and nested workers, cancels permissions and prompts, and leaves other conversations intact", async () => {
    const manager = await createManager();
    try {
      const archivedConv = "conv-archived";
      const activeConv = "conv-active";

      const parent = await manager.spawnWorker({
        conversation_id: archivedConv,
        name: "parent",
        prompt: "ready",
      });
      await waitForStatus(manager, parent.worker_id, "idle");

      const child = await manager.spawnWorker({
        conversation_id: archivedConv,
        parent_worker_id: parent.worker_id,
        name: "child",
        prompt: "[ASK_PERMISSION] need approval",
      });
      await waitForStatus(manager, child.worker_id, "needs_permission");

      const busy = await manager.spawnWorker({
        conversation_id: archivedConv,
        name: "busy",
        prompt: "[SLOW_TASK]",
      });
      await waitForStatus(manager, busy.worker_id, "running");

      const inboxWorker = await manager.spawnWorker({
        conversation_id: archivedConv,
        name: "messenger",
        prompt: "[POST_MAIN] done",
      });
      await waitForStatus(manager, inboxWorker.worker_id, "idle");

      const activeWorker = await manager.spawnWorker({
        conversation_id: activeConv,
        name: "keep-alive",
        prompt: "[POST_MAIN] still active",
      });
      await waitForStatus(manager, activeWorker.worker_id, "idle");

      // Record activeWorkerByConversation for archivedConv via pollEvents.
      const beforePoll = manager.pollEvents(parent.worker_id, 0, archivedConv);
      assert.equal(beforePoll.active_worker_id, parent.worker_id);
      assert.equal(beforePoll.workers.length, 4);
      assert.ok(beforePoll.main_messages.length >= 1);

      const statusEvents: Array<{ id: string; status: WorkerStatus }> = [];
      manager.on("worker_status", (id: string, status: WorkerStatus) => {
        statusEvents.push({ id, status });
      });

      const outcome = manager.closeConversation(archivedConv);
      assert.equal(outcome.conversation_id, archivedConv);
      assert.equal(outcome.closed_worker_ids.length, 4);
      assert.ok(outcome.closed_worker_ids.includes(parent.worker_id));
      assert.ok(outcome.closed_worker_ids.includes(child.worker_id));
      assert.ok(outcome.closed_worker_ids.includes(busy.worker_id));
      assert.ok(outcome.closed_worker_ids.includes(inboxWorker.worker_id));
      assert.ok(outcome.removed_messages >= 1);

      for (const id of outcome.closed_worker_ids) {
        assert.ok(
          statusEvents.some((ev) => ev.id === id && ev.status === "closed"),
          `expected closed status event for ${id}`,
        );
      }

      // Archived conversation state is completely gone.
      assert.deepEqual(manager.listWorkers(archivedConv, { strict: true }), []);
      const afterPoll = manager.pollEvents(undefined, 0, archivedConv);
      assert.deepEqual(afterPoll.workers, []);
      assert.equal(afterPoll.active_worker_id, null);
      assert.deepEqual(afterPoll.main_messages, []);
      assert.deepEqual(manager.getMainMessages(false, archivedConv), []);
      assert.deepEqual(manager.listTrackedConversationIds(), [activeConv]);

      const convSummaries = manager.listConversations();
      assert.deepEqual(
        convSummaries.map((c) => c.conversation_id),
        [activeConv],
      );

      // Active conversation worker and inbox message remain untouched.
      const remaining = manager.listWorkers(activeConv, { strict: true });
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0]?.worker_id, activeWorker.worker_id);
      assert.ok(manager.getMainMessages(false, activeConv).length >= 1);

      // Give any cancelled in-flight prompt a moment to settle and confirm worker is not resurrected.
      await delay(150);
      assert.deepEqual(manager.listWorkers(archivedConv, { strict: true }), []);
    } finally {
      await manager.shutdown();
    }
  });

  it("ignores empty conversation_id without removing unscoped workers", async () => {
    const manager = await createManager();
    try {
      const unscoped = await manager.spawnWorker({
        conversation_id: "",
        name: "unscoped",
        prompt: "ready",
      });
      await waitForStatus(manager, unscoped.worker_id, "idle");

      const outcome = manager.closeConversation("   ");
      assert.deepEqual(outcome, {
        conversation_id: "",
        closed_worker_ids: [],
        removed_messages: 0,
      });
      assert.equal(manager.listWorkers("", { strict: true }).length, 1);
    } finally {
      await manager.shutdown();
    }
  });

  it("purges all conversation state before emitting closed status so waitForEvent(all_idle) does not falsely resolve", async () => {
    const manager = await createManager();
    try {
      const conv = "conv-teardown-order";
      const running = await manager.spawnWorker({
        conversation_id: conv,
        name: "running-w",
        prompt: "[SLOW_TASK]",
      });
      await waitForStatus(manager, running.worker_id, "running");

      const idle = await manager.spawnWorker({
        conversation_id: conv,
        name: "idle-w",
        prompt: "[POST_MAIN] hello",
      });
      await waitForStatus(manager, idle.worker_id, "idle");

      const observedDuringListener: Array<{
        workerId: string;
        remainingWorkers: number;
        remainingInbox: number;
        unreadMain: number;
      }> = [];
      manager.on("worker_status", (id: string, status: WorkerStatus, summary: WorkerSummary) => {
        if (status === "closed" && summary.conversation_id === conv) {
          observedDuringListener.push({
            workerId: id,
            remainingWorkers: manager.listWorkers(conv, { strict: true }).length,
            remainingInbox: manager.getMainMessages(false, conv).length,
            unreadMain: summary.unread_main_messages,
          });
        }
      });

      const waitPromise = manager.waitForEvent({
        conversationId: conv,
        mode: "all_idle",
        timeoutSec: 0.2,
      });
      // Drain existing inbox message first so waitForEvent blocks until status changes.
      manager.getMainMessages(true, conv);
      const waitBlocked = manager.waitForEvent({
        conversationId: conv,
        mode: "all_idle",
        timeoutSec: 0.2,
      });

      manager.closeConversation(conv);

      assert.equal(observedDuringListener.length, 2);
      for (const obs of observedDuringListener) {
        assert.equal(obs.remainingWorkers, 0);
        assert.equal(obs.remainingInbox, 0);
        assert.equal(obs.unreadMain, 0);
      }

      const [firstWait, secondWait] = await Promise.all([waitPromise, waitBlocked]);
      assert.notEqual(firstWait.reason, "all_idle");
      assert.equal(secondWait.reason, "timeout");
      assert.deepEqual(secondWait.workers, []);
    } finally {
      await manager.shutdown();
    }
  });

  it("aborts spawnWorker with WORKER_CLOSED when conversation closes during config or child session setup", async () => {
    const manager = await createManager();
    try {
      const acp = (
        manager as unknown as {
          acp: {
            setConfigOption: (params: {
              sessionId: string;
              configId: string;
              value: string;
            }) => Promise<unknown>;
            newSession: (params: {
              cwd: string;
              mcpServers?: unknown[];
            }) => Promise<{ sessionId: string }>;
            prompt: (params: { sessionId: string; text: string }) => Promise<unknown>;
          };
        }
      ).acp;

      const origSetConfig = acp.setConfigOption.bind(acp);
      const origPrompt = acp.prompt.bind(acp);
      const origNewSession = acp.newSession.bind(acp);

      let promptCallsDuringConfigClose = 0;
      const convConfigRace = "conv-config-race";
      acp.setConfigOption = async (params) => {
        const res = await origSetConfig(params);
        manager.closeConversation(convConfigRace);
        return res;
      };
      acp.prompt = async (params) => {
        promptCallsDuringConfigClose += 1;
        return origPrompt(params);
      };

      await assert.rejects(
        () =>
          manager.spawnWorker({
            conversation_id: convConfigRace,
            name: "racy-config-worker",
            model: "gemini-4-neon",
            prompt: "should never start",
          }),
        (err: unknown) =>
          Boolean(
            err &&
              typeof err === "object" &&
              "code" in err &&
              (err as { code?: string }).code === "WORKER_CLOSED",
          ),
      );
      assert.equal(promptCallsDuringConfigClose, 0);
      assert.deepEqual(manager.listWorkers(convConfigRace, { strict: true }), []);

      // Restore config/prompt for child session/new race test.
      acp.setConfigOption = origSetConfig;
      acp.prompt = origPrompt;

      const convChildRace = "conv-child-race";
      const parent = await manager.spawnWorker({
        conversation_id: convChildRace,
        name: "parent-w",
        prompt: "ready",
      });
      await waitForStatus(manager, parent.worker_id, "idle");

      let childPromptCalls = 0;
      acp.newSession = async (params) => {
        const res = await origNewSession(params);
        manager.closeConversation(convChildRace);
        return res;
      };
      acp.prompt = async (params) => {
        childPromptCalls += 1;
        return origPrompt(params);
      };

      await assert.rejects(
        () =>
          manager.spawnWorker({
            conversation_id: convChildRace,
            parent_worker_id: parent.worker_id,
            name: "child-w",
            prompt: "should never start",
          }),
        (err: unknown) =>
          Boolean(
            err &&
              typeof err === "object" &&
              "code" in err &&
              (err as { code?: string }).code === "WORKER_CLOSED",
          ),
      );
      assert.equal(childPromptCalls, 0);
      assert.deepEqual(manager.listWorkers(convChildRace, { strict: true }), []);
    } finally {
      await manager.shutdown();
    }
  });
});
