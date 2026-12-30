import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { startDaemon } from "../../src/daemon.ts";
import { extractMentionTokens } from "../../src/workers/worker-manager.ts";
import { resolvePeerRecipient } from "../../src/workers/worker-mentions.ts";
import type { WorkerRecord } from "../../src/workers/worker-record.ts";
import { createManager, delay, MOCK_ACP, waitForStatus } from "../helpers/worker-test-utils.ts";

describe("telra_bus name resolution and @mention auto-handoff", () => {
  it("extracts mention tokens while ignoring code blocks, inline code, emails, and scoped packages", () => {
    const text = [
      "Hey @reviewer please check (@tester) and >@main.",
      "Duplicate @Reviewer should be deduped.",
      "Email foo@bar.com and package @scope/pkg must be ignored.",
      "Inline `@inline_ignored` must be ignored.",
      "```ts",
      "// @fenced_ignored",
      "const x = '@also_ignored';",
      "```",
    ].join("\n");

    assert.deepEqual(extractMentionTokens(text), ["reviewer", "tester", "main"]);
  });

  it("resolves post_message recipients by id, exact name, case-insensitive name, and @name with ambiguous/closed guards", async () => {
    const manager = createManager();
    try {
      const impl = await manager.spawnWorker({
        conversation_id: "conv-bus",
        name: "implementer",
        prompt: "ready",
      });
      const rev = await manager.spawnWorker({
        conversation_id: "conv-bus",
        name: "Reviewer",
        prompt: "ready",
      });
      const helperA = await manager.spawnWorker({
        conversation_id: "conv-bus",
        name: "helper",
        prompt: "ready",
      });
      const helperB = await manager.spawnWorker({
        conversation_id: "conv-bus",
        name: "helper",
        prompt: "ready",
      });
      const closedWorker = await manager.spawnWorker({
        conversation_id: "conv-bus",
        name: "archived",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(manager, impl.worker_id, "idle"),
        waitForStatus(manager, rev.worker_id, "idle"),
        waitForStatus(manager, helperA.worker_id, "idle"),
        waitForStatus(manager, helperB.worker_id, "idle"),
        waitForStatus(manager, closedWorker.worker_id, "idle"),
      ]);

      await manager.closeWorker(closedWorker.worker_id, "conv-bus");

      // Exact name
      const byExact = await manager.handlePostMessage(impl.worker_id, "Reviewer", "msg-exact");
      assert.equal(byExact.ok, true);
      assert.equal(byExact.delivered, "immediate");
      assert.equal(byExact.resolved_worker_id, rev.worker_id);
      assert.equal(byExact.resolved_name, "Reviewer");
      await waitForStatus(manager, rev.worker_id, "idle");

      // Case-insensitive + leading @
      const byAtCi = await manager.handlePostMessage(impl.worker_id, "@reviewer", "msg-at-ci");
      assert.equal(byAtCi.ok, true);
      assert.equal(byAtCi.delivered, "immediate");
      assert.equal(byAtCi.resolved_worker_id, rev.worker_id);
      await waitForStatus(manager, rev.worker_id, "idle");

      // Queued while busy
      await manager.followUpWorker(rev.worker_id, "[SLOW_TASK]", false, "conv-bus");
      await delay(50);
      const queued = await manager.handlePostMessage(impl.worker_id, "reviewer", "msg-queued");
      assert.equal(queued.ok, true);
      assert.equal(queued.delivered, "queued");
      assert.equal(queued.resolved_worker_id, rev.worker_id);

      // Duplicate spawn names are auto-disambiguated so @helper and @helper-2 stay unambiguous
      assert.equal(helperA.name, "helper");
      assert.equal(helperB.name, "helper-2");
      const toHelper2 = await manager.handlePostMessage(impl.worker_id, "@helper-2", "hi-2");
      assert.equal(toHelper2.ok, true);
      assert.equal(toHelper2.resolved_worker_id, helperB.worker_id);
      await waitForStatus(manager, helperB.worker_id, "idle");

      // resolvePeerRecipient still guards against duplicate active names directly
      const fakeWorkers = new Map<string, WorkerRecord>([
        [
          "w-a",
          {
            workerId: "w-a",
            conversationId: "conv-bus",
            name: "dup",
            status: "idle",
          } as WorkerRecord,
        ],
        [
          "w-b",
          {
            workerId: "w-b",
            conversationId: "conv-bus",
            name: "dup",
            status: "idle",
          } as WorkerRecord,
        ],
      ]);
      const ambig = resolvePeerRecipient(fakeWorkers, "dup", "conv-bus");
      assert.equal(ambig.kind, "error");
      if (ambig.kind === "error") {
        assert.equal(ambig.code, "ambiguous_recipient");
        assert.deepEqual(ambig.candidates?.map((c) => c.worker_id).sort(), ["w-a", "w-b"]);
      }

      // Closed target by name and by id
      const closedByName = await manager.handlePostMessage(impl.worker_id, "archived", "hi");
      assert.equal(closedByName.ok, false);
      assert.equal(closedByName.delivered, "recipient_closed");

      const closedById = await manager.handlePostMessage(
        impl.worker_id,
        closedWorker.worker_id,
        "hi",
      );
      assert.equal(closedById.ok, false);
      assert.equal(closedById.delivered, "recipient_closed");

      // Main inbox
      const toMain = await manager.handlePostMessage(impl.worker_id, "@main", "status");
      assert.equal(toMain.ok, true);
      assert.equal(toMain.delivered, "main_inbox");
      assert.equal(toMain.resolved_worker_id, "main");
      assert.equal(toMain.resolved_name, "main");

      // Prompt delivered to reviewer in the earlier turn includes friendly sender name and worker id
      const revResult = manager.getWorkerResult(rev.worker_id, undefined, "conv-bus", true);
      assert.match(revResult.final_message, new RegExp(`implementer \\(${impl.worker_id}\\)`));
    } finally {
      await manager.shutdown();
    }
  });

  it("auto-hands off @mentions bidirectionally, deduplicates same-turn post_message, ignores cancelled turns, and enforces hop limit", async () => {
    const manager = createManager({ maxAutoMentionHops: 2 });
    try {
      const impl = await manager.spawnWorker({
        conversation_id: "conv-handoff",
        name: "implementer",
        prompt: "ready",
      });
      const rev = await manager.spawnWorker({
        conversation_id: "conv-handoff",
        name: "reviewer",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(manager, impl.worker_id, "idle"),
        waitForStatus(manager, rev.worker_id, "idle"),
      ]);

      // 1) Same-turn explicit post_message dedup: reviewer must only receive ONE received peer_message
      const revReceivedBefore = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "received").length;

      await manager.followUpWorker(
        impl.worker_id,
        "[POST_PEER:reviewer:explicit-only] [REPLY:@reviewer duplicate-mention]",
        false,
        "conv-handoff",
      );
      await waitForStatus(manager, impl.worker_id, "idle");
      await delay(100);
      await waitForStatus(manager, rev.worker_id, "idle");

      const revReceivedAfter = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "received").length;
      assert.equal(revReceivedAfter - revReceivedBefore, 1);

      // Sender's event also transitions to delivered once dispatched.
      const implEventsAfter = manager.pollEvents(impl.worker_id, 0, "conv-handoff").events;
      const sentCard = implEventsAfter.find(
        (e) => e.type === "peer_message" && e.text === "explicit-only",
      );
      assert.equal(sentCard?.status, "delivered");
      assert.ok(
        implEventsAfter.some(
          (e) =>
            e.type === "peer_message_updated" &&
            e.target_seq === sentCard?.seq &&
            e.status === "delivered",
        ),
      );

      // 2) Bidirectional ping-pong stops at maxAutoMentionHops (2) and emits a warning
      await manager.followUpWorker(
        impl.worker_id,
        "[REPLY:@reviewer PING_PONG]",
        false,
        "conv-handoff",
      );
      await delay(250);
      await Promise.all([
        waitForStatus(manager, impl.worker_id, "idle"),
        waitForStatus(manager, rev.worker_id, "idle"),
      ]);

      const implEvents = manager.pollEvents(impl.worker_id, 0, "conv-handoff").events;
      assert.ok(
        implEvents.some(
          (e) => e.type === "warning" && (e.text ?? "").includes("Auto-mention hop limit (2)"),
        ),
        "expected hop limit warning event on implementer",
      );

      // 3) User follow-up resets hop counter and delivers again
      const revBeforeReset = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "received").length;

      await manager.followUpWorker(
        impl.worker_id,
        "[REPLY:@reviewer post-reset-handoff]",
        false,
        "conv-handoff",
      );
      await waitForStatus(manager, impl.worker_id, "idle");
      await delay(100);
      await waitForStatus(manager, rev.worker_id, "idle");

      const revAfterReset = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "received").length;
      assert.equal(revAfterReset - revBeforeReset, 1);

      // 4) Cancelled turn does not auto-handoff (even after emitting @reviewer)
      const revBeforeCancel = revAfterReset;
      await manager.followUpWorker(
        impl.worker_id,
        "[SLOW_MENTION:@reviewer]",
        false,
        "conv-handoff",
      );
      await delay(60);
      await manager.interruptWorker(impl.worker_id, undefined, "conv-handoff");
      await delay(80);
      const revAfterCancel = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "received").length;
      assert.equal(revAfterCancel, revBeforeCancel);

      // 5) Errored turn clears currentTurnText so stale @reviewer does not bleed into the next turn
      await manager.followUpWorker(
        impl.worker_id,
        "[ERROR_AFTER_CHUNK:@reviewer stale-error-mention]",
        false,
        "conv-handoff",
      );
      await waitForStatus(manager, impl.worker_id, "error");
      await manager.followUpWorker(
        impl.worker_id,
        "[REPLY:clean follow-up]",
        false,
        "conv-handoff",
      );
      await waitForStatus(manager, impl.worker_id, "idle");
      await delay(80);
      const revAfterErrorAndClean = manager
        .pollEvents(rev.worker_id, 0, "conv-handoff")
        .events.filter((e) => e.type === "peer_message" && e.status === "received").length;
      assert.equal(revAfterErrorAndClean, revBeforeCancel);
    } finally {
      await manager.shutdown();
    }
  });

  it("forwards enableAutoMentionHandoff and maxAutoMentionHops through startDaemon", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-daemon-opts-"));
    const daemon = await startDaemon({
      runtimeDir,
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      enableLoopbackMcp: true,
      enableAutoMentionHandoff: false,
    });
    try {
      const impl = await daemon.manager.spawnWorker({
        conversation_id: "conv-no-auto",
        name: "implementer",
        prompt: "ready",
      });
      const rev = await daemon.manager.spawnWorker({
        conversation_id: "conv-no-auto",
        name: "reviewer",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(daemon.manager, impl.worker_id, "idle"),
        waitForStatus(daemon.manager, rev.worker_id, "idle"),
      ]);
      await daemon.manager.followUpWorker(
        impl.worker_id,
        "[REPLY:@reviewer should-not-handoff]",
        false,
        "conv-no-auto",
      );
      await waitForStatus(daemon.manager, impl.worker_id, "idle");
      await delay(80);
      const revReceived = daemon.manager
        .pollEvents(rev.worker_id, 0, "conv-no-auto")
        .events.filter((e) => e.type === "peer_message" && e.status === "received").length;
      assert.equal(revReceived, 0);
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
