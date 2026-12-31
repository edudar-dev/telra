import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ConversationArchiveWatcher } from "../../src/daemon/archive-watcher.ts";
import { daemonHttpRequest } from "../../src/daemon/daemon-client.ts";
import { syncLsConnectionFromEnv } from "../../src/daemon/ls-connection.ts";
import { startDaemon } from "../../src/daemon.ts";
import {
  delay,
  runCtl,
  runHook,
  UNHURRIED_HOOK,
  waitForStatus,
} from "../helpers/worker-test-utils.ts";

const LIST_WORKERS_CALL = {
  conversationId: "conv-active",
  toolCall: {
    name: "call_mcp_tool",
    args: {
      ServerName: "telra_workers",
      ToolName: "list_workers",
      Arguments: { conversation_id: "conv-active" },
    },
  },
};

describe("archive watcher credential updates", () => {
  it("emits one-time diagnostics, ignores per-conversation 404s, and recovers on updateConnection", async () => {
    const diagnostics: string[] = [];
    const closed: string[] = [];
    let mode: "auth_fail" | "not_found" | "ok" = "auth_fail";
    let lsAddr = "";
    let csrf = "";

    const watcher = new ConversationArchiveWatcher({
      getConversationIds: () => ["conv-1"],
      onConversationArchived: (id) => {
        closed.push(id);
      },
      getLsAddress: () => lsAddr,
      getCsrfToken: () => csrf,
      intervalMs: 60_000,
      onDiagnostic: (msg) => diagnostics.push(msg),
      fetchImpl: async () => {
        if (mode === "auth_fail") {
          return new Response("unauthorized", { status: 401 });
        }
        if (mode === "not_found") {
          return new Response("missing", { status: 404 });
        }
        return new Response(JSON.stringify({ annotations: { archived: true } }), { status: 200 });
      },
    });

    // Missing credentials logs once across repeated polls.
    assert.equal(watcher.getStatus().state, "waiting_for_credentials");
    await watcher.checkOnce();
    await watcher.checkOnce();
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0] ?? "", /ANTIGRAVITY_LS_ADDRESS/);

    // Non-loopback URL is rejected without sending credentials.
    assert.equal(watcher.updateConnection("https://evil.example:4321", "tok-secret"), false);
    lsAddr = "https://evil.example:4321";
    csrf = "tok-secret";
    assert.equal(watcher.getStatus().state, "error");
    await watcher.checkOnce();
    await watcher.checkOnce();
    assert.equal(diagnostics.length, 2);
    assert.match(diagnostics[1] ?? "", /non-loopback/i);
    assert.ok(!diagnostics.join("\n").includes("tok-secret"));

    // Valid loopback credentials clear previous error and report 401 once.
    assert.equal(watcher.updateConnection("127.0.0.1:4321", "tok-stale"), true);
    assert.equal(watcher.getStatus().state, "active");
    await watcher.checkOnce();
    await watcher.checkOnce();
    assert.equal(watcher.getStatus().state, "error");
    assert.equal(diagnostics.length, 3);
    assert.match(diagnostics[2] ?? "", /401/);

    // Refreshed token clears error; per-conversation 404 does not mark watcher as errored.
    mode = "not_found";
    assert.equal(watcher.updateConnection("127.0.0.1:4322", "tok-fresh"), true);
    await watcher.checkOnce();
    assert.equal(watcher.getStatus().state, "active");
    assert.equal(watcher.getStatus().last_error, null);
    assert.equal(diagnostics.length, 3);
    assert.deepEqual(closed, []);

    // Once archived response arrives, worker closes and last_success_at is populated.
    mode = "ok";
    const archived = await watcher.checkOnce();
    assert.deepEqual(archived, ["conv-1"]);
    assert.deepEqual(closed, ["conv-1"]);
    assert.equal(watcher.getStatus().state, "active");
    assert.ok(watcher.getStatus().last_success_at);
  });

  it("syncs LS credentials into a daemon started without env vars via HTTP, telra-ctl, and hook", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-archive-sync-"));
    const archivedSet = new Set<string>(["conv-archived"]);
    const seenAuth: string[] = [];
    const seenUrls: string[] = [];
    const daemon = await startDaemon({
      runtimeDir,
      acpCommand: process.execPath,
      acpArgs: [path.resolve("test/helpers/mock-acp-server.ts")],
      sandbox: false,
      enableLoopbackMcp: true,
      archivePollIntervalMs: 60_000,
      lsAddress: "",
      csrfToken: "",
      archiveFetch: async (input, init) => {
        seenUrls.push(String(input));
        const headers = init?.headers as Record<string, string>;
        seenAuth.push(headers["x-antigravity-csrf-token"] ?? "");
        const body = JSON.parse(String(init?.body ?? "{}")) as { conversationId?: string };
        const id = body.conversationId ?? "";
        return new Response(
          JSON.stringify({ id, annotations: { archived: archivedSet.has(id) } }),
          { status: 200 },
        );
      },
    });
    try {
      const wArchived = await daemon.manager.spawnWorker({
        conversation_id: "conv-archived",
        name: "archived-w",
        prompt: "ready",
      });
      const wActive = await daemon.manager.spawnWorker({
        conversation_id: "conv-active",
        name: "active-w",
        prompt: "ready",
      });
      await Promise.all([
        waitForStatus(daemon.manager, wArchived.worker_id, "idle"),
        waitForStatus(daemon.manager, wActive.worker_id, "idle"),
      ]);

      // Initially waiting_for_credentials, no token exposed on /health.
      const initialHealth = await daemonHttpRequest<{
        archive_watcher: {
          state: string;
          has_ls_address: boolean;
          has_csrf_token: boolean;
          ls_address: string | null;
        };
      }>(daemon.info, "GET", "/health");
      assert.equal(initialHealth.status, 200);
      assert.equal(initialHealth.data.archive_watcher.state, "waiting_for_credentials");
      assert.equal(initialHealth.data.archive_watcher.has_ls_address, false);
      assert.equal(initialHealth.data.archive_watcher.has_csrf_token, false);
      assert.equal(initialHealth.data.archive_watcher.ls_address, null);

      // Validation rejects missing fields and non-loopback origins.
      const missingRes = await daemonHttpRequest(daemon.info, "POST", "/archive-watcher/config", {
        ls_address: "127.0.0.1:4321",
      });
      assert.equal(missingRes.status, 400);
      const nonLoopbackRes = await daemonHttpRequest(
        daemon.info,
        "POST",
        "/archive-watcher/config",
        { ls_address: "https://evil.example:4321", csrf_token: "tok-bad" },
      );
      assert.equal(nonLoopbackRes.status, 400);

      // syncLsConnectionFromEnv returns false silently when env vars are unset.
      assert.equal(await syncLsConnectionFromEnv(daemon.info, { env: {} }), false);

      // Syncing via POST /archive-watcher/config updates credentials and triggers catch-up cleanup.
      const secret1 = "tok-sync-secret-1";
      const syncOk = await syncLsConnectionFromEnv(daemon.info, {
        env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5111", ANTIGRAVITY_CSRF_TOKEN: secret1 },
        workerCheck: { runtimeDir },
      });
      assert.equal(syncOk, true);

      const deadline = Date.now() + 2_000;
      while (
        daemon.manager.listWorkers("conv-archived", { strict: true }).length > 0 &&
        Date.now() < deadline
      ) {
        await delay(20);
      }
      assert.deepEqual(daemon.manager.listWorkers("conv-archived", { strict: true }), []);
      assert.equal(daemon.manager.listWorkers("conv-active", { strict: true }).length, 1);
      assert.ok(seenUrls.some((u) => u.startsWith("http://127.0.0.1:5111/")));
      assert.ok(seenAuth.includes(secret1));

      const afterSyncHealth = await daemonHttpRequest<{
        archive_watcher: { state: string; ls_address: string | null };
      }>(daemon.info, "GET", "/health");
      assert.equal(afterSyncHealth.data.archive_watcher.state, "active");
      assert.equal(afterSyncHealth.data.archive_watcher.ls_address, "http://127.0.0.1:5111");
      assert.ok(!JSON.stringify(afterSyncHealth.data).includes(secret1));

      // telra-ctl status refreshes credentials after a simulated LS restart.
      const secret2 = "tok-ctl-secret-2";
      const ctlRes = await runCtl(runtimeDir, ["status"], {
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5222",
        ANTIGRAVITY_CSRF_TOKEN: secret2,
      });
      assert.equal(ctlRes.code, 0);
      assert.ok(!ctlRes.stdout.includes(secret2));
      const ctlHealth = JSON.parse(ctlRes.stdout) as {
        archive_watcher: { state: string; ls_address: string | null };
      };
      assert.equal(ctlHealth.archive_watcher.state, "active");
      assert.equal(ctlHealth.archive_watcher.ls_address, "http://127.0.0.1:5222");

      // PreToolUse hook refreshes credentials for telra_workers calls without failing or leaking tokens.
      const secret3 = "tok-hook-secret-3";
      const hookEnv = {
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5333",
        ANTIGRAVITY_CSRF_TOKEN: secret3,
      };
      const hookProc = await runHook(runtimeDir, LIST_WORKERS_CALL, hookEnv, UNHURRIED_HOOK);
      assert.deepEqual(JSON.parse(hookProc.stdout), {});
      assert.ok(!hookProc.stdout.includes(secret3));
      assert.ok(!hookProc.stderr.includes(secret3));

      const afterHookHealth = await daemonHttpRequest<{
        archive_watcher: { state: string; ls_address: string | null };
      }>(daemon.info, "GET", "/health");
      assert.equal(afterHookHealth.data.archive_watcher.ls_address, "http://127.0.0.1:5333");

      // Unrelated MCP tool calls do not push credentials via hook.
      const unrelatedCall = {
        conversationId: "conv-active",
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "other_server", ToolName: "list_workers", Arguments: {} },
        },
      };
      await runHook(runtimeDir, unrelatedCall, {
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5444",
        ANTIGRAVITY_CSRF_TOKEN: "tok-ignored",
      });
      const afterUnrelatedHealth = await daemonHttpRequest<{
        archive_watcher: { ls_address: string | null };
      }>(daemon.info, "GET", "/health");
      assert.equal(afterUnrelatedHealth.data.archive_watcher.ls_address, "http://127.0.0.1:5333");
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("keeps the app's connection when a worker runs telra-ctl or the hook", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-archive-worker-"));
    const daemon = await startDaemon({
      runtimeDir,
      acpCommand: process.execPath,
      acpArgs: [path.resolve("test/helpers/mock-acp-server.ts")],
      acpEnv: { ...process.env, TELRA_RUNTIME_DIR: runtimeDir },
      sandbox: false,
      archivePollIntervalMs: 0,
      lsAddress: "127.0.0.1:5111",
      csrfToken: "tok-app",
    });
    try {
      const request = {
        env: {
          ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5999",
          ANTIGRAVITY_CSRF_TOKEN: "tok-worker",
        },
        hookPayload: LIST_WORKERS_CALL,
      };
      const worker = await daemon.manager.spawnWorker({
        conversation_id: "conv-probe",
        prompt: `[HOST_SYNC:${JSON.stringify(request)}]`,
      });
      await waitForStatus(daemon.manager, worker.worker_id, "idle", 30_000);
      const ran = JSON.parse(
        daemon.manager.getWorkerResult(worker.worker_id).final_message ?? "",
      ) as { ctlCode: number; hookOutput: string };
      assert.equal(ran.ctlCode, 0);
      assert.deepEqual(JSON.parse(ran.hookOutput), {});
      assert.equal(daemon.archiveWatcher.getStatus().ls_address, "http://127.0.0.1:5111");
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("does not trigger catch-up polling or flip status from disabled when archivePollIntervalMs is 0", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-archive-disabled-"));
    let fetchCalls = 0;
    const daemon = await startDaemon({
      runtimeDir,
      acpCommand: process.execPath,
      acpArgs: [path.resolve("test/helpers/mock-acp-server.ts")],
      sandbox: false,
      enableLoopbackMcp: true,
      archivePollIntervalMs: 0,
      lsAddress: "",
      csrfToken: "",
      archiveFetch: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ annotations: { archived: true } }), { status: 200 });
      },
    });
    try {
      const worker = await daemon.manager.spawnWorker({
        conversation_id: "conv-disabled",
        name: "disabled-w",
        prompt: "ready",
      });
      await waitForStatus(daemon.manager, worker.worker_id, "idle");

      const res = await daemonHttpRequest<{
        ok: boolean;
        updated: boolean;
        archive_watcher: { state: string };
      }>(daemon.info, "POST", "/archive-watcher/config", {
        ls_address: "127.0.0.1:5555",
        csrf_token: "tok-disabled",
      });
      assert.equal(res.status, 200);
      assert.equal(res.data.updated, true);
      assert.equal(res.data.archive_watcher.state, "disabled");

      await delay(50);
      assert.equal(fetchCalls, 0);
      assert.equal(daemon.manager.listWorkers("conv-disabled", { strict: true }).length, 1);

      // Even after an explicit checkOnce(), status remains "disabled".
      await daemon.archiveWatcher.checkOnce();
      assert.equal(daemon.archiveWatcher.getStatus().state, "disabled");
      const health = await daemonHttpRequest<{ archive_watcher: { state: string } }>(
        daemon.info,
        "GET",
        "/health",
      );
      assert.equal(health.data.archive_watcher.state, "disabled");
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("drops stale in-flight poll results and runs a follow-up check when credentials change mid-poll", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const diagnostics: string[] = [];
    const closed: string[] = [];
    const seenTokens: string[] = [];

    const watcher = new ConversationArchiveWatcher({
      getConversationIds: () => ["conv-1", "conv-2"],
      onConversationArchived: (id) => {
        closed.push(id);
      },
      getLsAddress: () => "127.0.0.1:4321",
      getCsrfToken: () => "tok-old",
      intervalMs: 60_000,
      onDiagnostic: (msg) => diagnostics.push(msg),
      fetchImpl: async (_input, init) => {
        const headers = init?.headers as Record<string, string>;
        const token = headers["x-antigravity-csrf-token"] ?? "";
        seenTokens.push(token);
        if (token === "tok-old") {
          await firstGate;
          return new Response("unauthorized", { status: 401 });
        }
        return new Response(JSON.stringify({ annotations: { archived: true } }), { status: 200 });
      },
    });

    const firstPoll = watcher.checkOnce();
    await delay(10);

    // Refresh credentials while the stale poll is still blocked.
    assert.equal(watcher.updateConnection("127.0.0.1:4322", "tok-new"), true);
    releaseFirst();
    await firstPoll;

    // Wait briefly for the queued follow-up checkOnce() to finish.
    const deadline = Date.now() + 1_000;
    while (closed.length < 2 && Date.now() < deadline) {
      await delay(10);
    }

    // Stale 401 must not have emitted a diagnostic or overwritten status; both archived conversations close on fresh creds.
    assert.deepEqual(diagnostics, []);
    assert.equal(watcher.getStatus().state, "active");
    assert.equal(watcher.getStatus().last_error, null);
    assert.deepEqual(closed, ["conv-1", "conv-2"]);
    assert.equal(seenTokens.filter((t) => t === "tok-old").length, 1);
  });
});
