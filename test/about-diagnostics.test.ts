import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { daemonHttpRequest } from "../src/daemon-client.ts";
import { startDaemon } from "../src/daemon.ts";
import { assembleSidebarHtml } from "../src/sidebar-html.ts";
import type { PollEventsResult } from "../src/types.ts";
import { resolveBuildInfo, VERSION } from "../src/version.ts";
import { createSidebarHarness } from "./helpers/sidebar-harness.ts";
import { MOCK_ACP, runMcpSession, UI_CAPABILITIES } from "./helpers/worker-test-utils.ts";

async function loadAboutModule() {
  const url = new URL("../ui/scripts/about.js", import.meta.url).href;
  return (await import(url)) as {
    sanitizeDiagnosticText: (raw: unknown, maxLength?: number) => string;
    formatBuildDate: (iso: string, zone?: { locale?: string; timeZone?: string }) => string;
    computeConnectionState: (
      isConnected: boolean,
      initError: string | null,
      pollErrorCount: number,
    ) => string;
    hasVersionMismatch: (uiVersion: string, serverVersion: string | null) => boolean;
    buildDiagnosticsSnapshot: (input: Record<string, unknown>) => Record<string, unknown>;
    formatDiagnosticsMarkdown: (snap: Record<string, unknown>) => string;
  };
}

describe("build info and sidebar injection", () => {
  it("resolves env overrides and falls back cleanly outside a git repo", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-nogit-"));
    try {
      const fallback = resolveBuildInfo({
        version: "1.2.3",
        cwd: tmpDir,
        env: {},
        fallbackDate: "2026-12-28T12:00:00.000Z",
      });
      assert.deepEqual(fallback, {
        version: "1.2.3-dev",
        buildId: "dev",
        buildDate: "2026-12-28T12:00:00.000Z",
      });

      const overridden = resolveBuildInfo({
        version: "1.2.3",
        cwd: tmpDir,
        env: { TELRA_BUILD_ID: " abc1234 ", TELRA_BUILD_DATE: " 2026-12-27T01:02:03Z " },
        fallbackDate: "2026-12-28T12:00:00.000Z",
      });
      assert.deepEqual(overridden, {
        version: "1.2.3-dev",
        buildId: "abc1234",
        buildDate: "2026-12-27T01:02:03Z",
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reads the stamp git archive leaves, below env overrides", () => {
    const install = fs.mkdtempSync(path.join(os.tmpdir(), "telra-stamped-"));
    try {
      fs.mkdirSync(path.join(install, "src"));
      const writeStamp = (commit: string, date: string, describe = "") =>
        fs.writeFileSync(
          path.join(install, "src", "build-stamp.json"),
          JSON.stringify({ commit, date, describe }),
        );
      const resolve = (env: NodeJS.ProcessEnv = {}) =>
        resolveBuildInfo({ version: "1.2.3", cwd: install, env, fallbackDate: "fallback" });

      writeStamp("0123456789abcdef0123456789abcdef01234567", "2026-12-20T10:00:00+01:00");
      assert.deepEqual(resolve(), {
        version: "1.2.3-dev",
        buildId: "0123456",
        buildDate: "2026-12-20T10:00:00+01:00",
      });
      assert.equal(resolve({ TELRA_BUILD_ID: "override" }).buildId, "override");

      const commit = "0123456789abcdef0123456789abcdef01234567";
      const versionFor = (describe: string) => {
        writeStamp(commit, "2026-12-20T10:00:00+01:00", describe);
        return resolve().version;
      };
      assert.equal(versionFor("v1.2.3"), "1.2.3");
      assert.equal(versionFor("v1.2.3-4-g0123456"), "1.2.3-dev");
      assert.equal(versionFor("v1.2.2"), "1.2.3-dev");

      // A checkout holds the placeholders git archive would have replaced.
      writeStamp("$Format:%H$", "$Format:%cI$");
      assert.deepEqual(resolve(), { version: "1.2.3-dev", buildId: "dev", buildDate: "fallback" });
    } finally {
      fs.rmSync(install, { recursive: true, force: true });
    }
  });

  it("shows the plain version only in a checkout of the matching tag", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "telra-tagged-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
          cwd: repo,
        });
      const commit = () => git("commit", "-q", "--no-gpg-sign", "--allow-empty", "-m", "x");
      const version = () => resolveBuildInfo({ version: "1.2.3", cwd: repo, env: {} }).version;
      git("init", "-q");
      commit();
      assert.equal(version(), "1.2.3-dev");
      git("tag", "--no-sign", "v1.2.2");
      assert.equal(version(), "1.2.3-dev");
      git("tag", "--no-sign", "v1.2.3");
      assert.equal(version(), "1.2.3");
      commit();
      assert.equal(version(), "1.2.3-dev");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("ignores a repository that only contains the install directory", () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), "telra-outer-"));
    try {
      const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
      execFileSync("git", ["init", "-q"], { cwd: outer });
      execFileSync("git", [...identity, "commit", "-q", "--allow-empty", "-m", "x"], {
        cwd: outer,
      });
      const nested = path.join(outer, "plugin");
      fs.mkdirSync(nested);
      const info = resolveBuildInfo({ cwd: nested, env: {}, fallbackDate: "fallback" });
      assert.equal(info.buildId, "dev");
      assert.equal(info.buildDate, "fallback");
      assert.notEqual(resolveBuildInfo({ cwd: outer, env: {} }).buildId, "dev");
    } finally {
      fs.rmSync(outer, { recursive: true, force: true });
    }
  });

  it("injects APP_VERSION, APP_BUILD_ID, and APP_BUILD_DATE into assembled sidebar HTML", () => {
    const html = assembleSidebarHtml(undefined, {
      buildInfo: {
        version: "9.8.7",
        buildId: "deadbee",
        buildDate: "2026-12-27T11:30:00.000Z",
      },
    });
    assert.ok(html.includes('const APP_VERSION = "9.8.7";'));
    assert.ok(html.includes('const APP_BUILD_ID = "deadbee";'));
    assert.ok(html.includes('const APP_BUILD_DATE = "2026-12-27T11:30:00.000Z";'));
    assert.ok(html.includes('<dialog id="aboutDialog"'));
    const dialogTag = html.match(/<dialog id="aboutDialog"[^>]*>/)?.[0] ?? "";
    assert.ok(dialogTag.includes('closedby="any"'));
    assert.ok(dialogTag.includes('aria-labelledby="aboutDialogTitle"'));
    assert.ok(!dialogTag.includes('role="dialog"'));
    assert.ok(!dialogTag.includes("aria-modal"));
  });
});

describe("ui/scripts/about.js helpers", () => {
  it("sanitizes tokens, bearer headers, paths, local endpoints, and truncates long errors", async () => {
    const about = await loadAboutModule();

    const raw =
      "Bearer secret-xyz token=abc123 csrfToken: def456 /Users/alice/private/file.ts file:///home/bob/x http://127.0.0.1:41234 C:\\Users\\eve\\a.ts";
    const cleaned = about.sanitizeDiagnosticText(raw, 400);
    assert.ok(!cleaned.includes("secret-xyz"));
    assert.ok(!cleaned.includes("abc123"));
    assert.ok(!cleaned.includes("def456"));
    assert.ok(!cleaned.includes("/Users/alice"));
    assert.ok(!cleaned.includes("file:///home/bob"));
    assert.ok(!cleaned.includes("127.0.0.1:41234"));
    assert.ok(!cleaned.includes("C:\\Users\\eve"));
    assert.match(cleaned, /Bearer \[redacted\]/);
    assert.match(cleaned, /\[path\]/);
    assert.match(cleaned, /\[local\]/);

    const secrets = [
      "access_token=abc123",
      "ANTIGRAVITY_CSRF_TOKEN=abc123",
      "GEMINI_API_KEY=abc123",
      "client_secret=abc123",
      "api-key: abc123",
      '"csrfToken":"abc123"',
      "conversation_id=abc123",
    ];
    for (const secret of secrets) {
      assert.ok(!about.sanitizeDiagnosticText(secret).includes("abc123"), secret);
    }
    for (const file of [
      "/run/user/501/telra/d.sock",
      "/root/x",
      "/opt/y",
      "/Volumes/Work/z",
      "~/notes/a.txt",
      "path:/Users/alice/a",
    ]) {
      assert.match(about.sanitizeDiagnosticText(`at ${file}`), /\[path\]$/, file);
    }
    assert.equal(about.sanitizeDiagnosticText("http://[::1]:4000"), "http://[local]");
    assert.equal(
      about.sanitizeDiagnosticText("no such 0f8fad5b-d9cb-469f-a165-70867728950e"),
      "no such [id]",
    );
    assert.equal(
      about.sanitizeDiagnosticText("GET http://example.com/a"),
      "GET http://example.com/a",
    );

    const truncated = about.sanitizeDiagnosticText("x".repeat(200), 120);
    assert.equal(truncated.length, 120);
    assert.ok(truncated.endsWith("…"));
  });

  it("computes connection states, detects version mismatches, and formats markdown without sensitive fields", async () => {
    const about = await loadAboutModule();

    assert.equal(about.computeConnectionState(false, "Init failed", 0), "init error");
    assert.equal(about.computeConnectionState(false, null, 0), "connecting");
    assert.equal(about.computeConnectionState(true, null, 0), "connected");
    assert.equal(about.computeConnectionState(true, null, 2), "connected");
    assert.equal(about.computeConnectionState(true, null, 3), "disconnected");
    assert.equal(about.hasVersionMismatch("0.1.0", "0.1.0"), false);
    assert.equal(about.hasVersionMismatch("0.1.0", "0.2.0"), true);
    assert.equal(about.hasVersionMismatch("0.1.0", null), false);

    const iso = "2026-12-27T11:30:45.000Z";
    const newYork = { locale: "en-US", timeZone: "America/New_York" };
    assert.match(about.formatBuildDate(iso, newYork), /^Dec 27, 2026, 6:30\sAM EST$/);
    const berlin = { locale: "de-DE", timeZone: "Europe/Berlin" };
    assert.match(about.formatBuildDate(iso, berlin), /^27\. Dez\. 2026, 12:30 MEZ$/);
    // With no zone given, the machine's own locale and time zone apply.
    const { locale, timeZone } = new Intl.DateTimeFormat().resolvedOptions();
    assert.equal(about.formatBuildDate(iso), about.formatBuildDate(iso, { locale, timeZone }));
    assert.equal(about.formatBuildDate(""), "Unknown");

    const nowMs = Date.parse("2026-12-27T12:00:00.000Z");
    const snap = about.buildDiagnosticsSnapshot({
      version: "0.1.0",
      buildId: "f0b953c",
      buildDate: "2026-12-27T11:30:00.000Z",
      connected: true,
      initError: null,
      pollErrorCount: 2,
      lastPollError: "HTTP 500 Bearer tok-123 at /Users/alice/app for conv-private",
      lastPollOkAt: "2026-12-27T11:59:50.000Z",
      serverDiagnostics: {
        mcpVersion: "0.2.0",
        daemonVersion: "0.1.0",
        daemonOk: true,
        daemonPid: 99999,
        daemonStartedAt: "2026-12-27T11:00:00.000Z",
      },
      conversationId: "conv-private",
      scopeSource: "host",
      workers: [
        { worker_id: "w-1", status: "running" },
        { worker_id: "w-2", status: "idle" },
        { worker_id: "w-3", status: "closed" },
      ],
      nowMs,
    });

    assert.equal(snap.versionMismatch, true);
    assert.equal(snap.mcpMismatch, true);
    assert.equal(snap.daemonMismatch, false);
    assert.equal(snap.openWorkers, 2);
    assert.equal(snap.activeWorkers, 1);
    assert.equal(snap.lastPollRel, "10s ago");

    const md = about.formatDiagnosticsMarkdown(snap);
    assert.match(md, /### Telra Diagnostics/);
    const built = about.formatBuildDate("2026-12-27T11:30:00.000Z");
    assert.ok(md.includes(`Version: 0.1.0 (build f0b953c, ${built})`), md);
    assert.match(md, /mismatch \(UI 0\.1\.0, MCP 0\.2\.0, daemon 0\.1\.0\)/);
    assert.match(md, /Connection: connected/);
    assert.match(md, /Daemon: unknown \(started 2026-12-27T11:00:00\.000Z\)/);
    assert.match(md, /Consecutive poll errors: 2/);
    assert.match(md, /Scope source: host/);
    assert.match(md, /Workers: 2 open \(1 active\)/);
    assert.ok(!md.includes("tok-123"));
    assert.ok(!md.includes("conv-private"));
    assert.ok(!md.includes("/Users/alice"));
    assert.ok(!md.includes("99999"), "copied snippet should omit daemon PID");
  });
});

describe("daemon and MCP diagnostics metadata", () => {
  it("reports daemon version and start time on /health and /events, and mcp_version in poll_events", async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-diag-"));
    const daemon = await startDaemon({
      runtimeDir,
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      enableLoopbackMcp: false,
    });

    try {
      const health = await daemonHttpRequest<{
        ok: boolean;
        pid: number;
        version: string;
        started_at: string;
      }>(daemon.info, "GET", "/health");
      assert.equal(health.status, 200);
      assert.equal(health.data.ok, true);
      assert.equal(health.data.version, VERSION);
      assert.equal(health.data.started_at, daemon.info.startedAt);

      const events = await daemonHttpRequest<PollEventsResult>(
        daemon.info,
        "GET",
        "/events?since_seq=0",
      );
      assert.equal(events.status, 200);
      assert.deepEqual(events.data.diagnostics, {
        daemon_ok: true,
        daemon_version: VERSION,
        daemon_pid: process.pid,
        daemon_started_at: daemon.info.startedAt,
      });

      const mcpReplies = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { capabilities: UI_CAPABILITIES },
          },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "poll_events", arguments: { since_seq: 0 } },
          },
        ],
        { TELRA_RUNTIME_DIR: runtimeDir },
      );
      const pollReply = mcpReplies.find((m) => m.id === 2) as
        | { result?: { structuredContent?: PollEventsResult } }
        | undefined;
      assert.deepEqual(pollReply?.result?.structuredContent?.diagnostics, {
        daemon_ok: true,
        daemon_version: VERSION,
        daemon_pid: process.pid,
        daemon_started_at: daemon.info.startedAt,
        mcp_version: VERSION,
      });
    } finally {
      await daemon.close();
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

describe("About dialog sidebar integration", () => {
  it("tracks poll diagnostics, mismatch alert, and consecutive poll errors cleanly", async () => {
    const h = createSidebarHarness({ autoInit: true, conversationId: "conv-diag" });
    await h.flush();

    const firstPoll = h.postedMessages.find(
      (m) =>
        m.method === "tools/call" &&
        (m.params as { name?: string } | undefined)?.name === "poll_events",
    );
    assert.ok(firstPoll?.id);

    h.respond(firstPoll.id, {
      structuredContent: {
        conversation_id: "conv-diag",
        workers: [
          {
            worker_id: "w-1",
            name: "alpha",
            status: "running",
            model: "gemini-helium",
            thought_level: "high",
            mode: "auto",
            last_seq: 1,
          },
        ],
        active_worker_id: "w-1",
        events: [],
        pending_permissions: [],
        next_seq: 1,
        diagnostics: {
          mcp_version: "9.9.9",
          daemon_version: VERSION,
          daemon_ok: true,
          daemon_pid: 4242,
          daemon_started_at: new Date().toISOString(),
        },
      },
    });
    await h.flush();

    (h.getEl("aboutBtn").dispatch as (type: string) => void)("click");
    assert.equal(h.getEl("aboutDialog").open, true);
    assert.equal(h.getEl("aboutVersionValue").textContent, VERSION);
    assert.equal(h.getEl("aboutConnectionBadge").textContent, "connected");
    assert.equal(h.getEl("aboutServerVersionBadge").textContent, "mismatch");
    assert.equal(h.getEl("aboutMismatchAlert").hidden, false);
    assert.equal(h.getEl("aboutDaemonBadge").textContent, "healthy · PID 4242");
    assert.equal(h.getEl("aboutPollErrorsBadge").textContent, "0");
    assert.equal(h.getEl("aboutScopeValue").textContent, "host");
    assert.equal(h.getEl("aboutWorkersValue").textContent, "1 open (1 active)");

    // Trigger 3 consecutive poll failures with sensitive error text
    for (let i = 1; i <= 3; i++) {
      h.runPollTimer();
      const polls = h.postedMessages.filter(
        (m) =>
          m.method === "tools/call" &&
          (m.params as { name?: string } | undefined)?.name === "poll_events",
      );
      const latest = polls.at(-1);
      assert.ok(latest?.id);
      h.respond(latest.id, {
        isError: true,
        content: [{ type: "text", text: '{"error":{"code":"DAEMON_ERROR"}}' }],
        structuredContent: {
          error: { message: `HTTP 503 Bearer secret-${i}` },
        },
      });
      await h.flush();
    }

    assert.equal(h.getEl("aboutConnectionBadge").textContent, "disconnected");
    assert.equal(h.getEl("aboutPollErrorsBadge").textContent, "3");
    assert.equal(h.getEl("aboutDaemonBadge").textContent, "unknown · PID 4242");
    assert.equal(h.getEl("aboutPollErrorDetail").hidden, false);
    assert.match(String(h.getEl("aboutPollErrorDetail").textContent), /Bearer \[redacted\]/);
    assert.ok(!String(h.getEl("aboutPollErrorDetail").textContent).includes("secret-3"));
  });
});

describe("About dialog init errors", () => {
  it("shows and copies the formatted init error, not [object Object]", async () => {
    const h = createSidebarHarness();
    const init = h.postedMessages.find((m) => m.method === "ui/initialize");
    assert.ok(init?.id);
    h.sendFromHost({ jsonrpc: "2.0", id: init.id, error: { message: "host said no" } });
    await h.flush();
    (h.getEl("aboutBtn").dispatch as (type: string) => void)("click");
    const text = String(h.getEl("aboutMismatchAlert").textContent);
    assert.match(text, /host said no/);
    assert.ok(!text.includes("[object Object]"));
  });
});

async function openWithDiagnostics(diagnostics: Record<string, unknown>) {
  const h = createSidebarHarness({ autoInit: true, conversationId: "conv-diag" });
  await h.flush();
  const poll = h.postedMessages.find(
    (m) =>
      m.method === "tools/call" &&
      (m.params as { name?: string } | undefined)?.name === "poll_events",
  );
  assert.ok(poll?.id);
  h.respond(poll.id, {
    structuredContent: {
      conversation_id: "conv-diag",
      workers: [],
      events: [],
      pending_permissions: [],
      next_seq: 0,
      diagnostics,
    },
  });
  await h.flush();
  return h;
}

function openAbout(h: ReturnType<typeof createSidebarHarness>) {
  (h.getEl("aboutBtn").dispatch as (type: string) => void)("click");
}

describe("About dialog live updates", () => {
  it("does not rewrite unchanged text on later renders", async () => {
    const h = await openWithDiagnostics({ mcp_version: "9.9.9" });
    openAbout(h);
    let writes = 0;
    for (const id of ["aboutVersionValue", "aboutMismatchAlert", "aboutConnectionBadge"]) {
      const el = h.getEl(id);
      let text = el.textContent;
      Object.defineProperty(el, "textContent", {
        get: () => text,
        set: (value) => {
          writes += 1;
          text = value;
        },
      });
    }
    openAbout(h);
    assert.equal(writes, 0);
    assert.match(
      String(h.getEl("aboutMismatchAlert").textContent),
      /Close and reopen the Telra side pane/,
    );
  });
});

describe("About dialog version mismatch advice", () => {
  it("tells the user to stop an old daemon and shows its version", async () => {
    const h = await openWithDiagnostics({ mcp_version: VERSION, daemon_version: "0.0.1" });
    openAbout(h);
    const alert = String(h.getEl("aboutMismatchAlert").textContent);
    assert.match(alert, /telra-ctl stop-daemon/);
    assert.ok(!alert.includes("side pane"));
    assert.equal(h.getEl("aboutServerVersionValue").textContent, "0.0.1");
  });
});
