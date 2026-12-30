import path from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkerMode } from "../../src/types.ts";
import type { DemoToolStep } from "./demo-acp-server.ts";

interface ModelSpec {
  id: string;
  efforts: readonly string[];
}

export const MODELS: readonly ModelSpec[] = [
  { id: "gemini-neon", efforts: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-carbon", efforts: ["low", "medium", "high"] },
  { id: "gemini-helium", efforts: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-hydrogen", efforts: ["low", "medium", "high", "xhigh"] },
];

export const MODES: readonly WorkerMode[] = ["default", "accept-edits", "auto", "plan"];

export const CONVERSATION_TOPICS = [
  "auth-hardening",
  "sidebar-polish",
  "checkout-latency",
  "db-migration",
  "ci-flake-triage",
  "api-v2-rollout",
  "cache-eviction",
  "search-ranking",
  "billing-webhooks",
  "telemetry-cleanup",
];

interface FollowUpTurnBlueprint {
  prompt: string;
  thought: string;
  tools: DemoToolStep[];
  chunks: readonly string[];
}

interface WorkerBlueprint {
  namePrefix: string;
  prompts: readonly string[];
  thought: string;
  tools: DemoToolStep[];
  chunks: readonly string[];
  followUpTurns: readonly FollowUpTurnBlueprint[];
  activeFollowUpPrompt?: string;
  streamChunks?: readonly string[];
  permission?: {
    title: string;
    afterAllowText: string;
    afterDenyText: string;
  };
  errorMessage?: string;
  steerPrompt?: string;
  postMainMessage?: string;
}

export const WORKER_BLUEPRINTS: readonly WorkerBlueprint[] = [
  {
    namePrefix: "auth-auditor",
    prompts: [
      "Audit the session refresh middleware for race conditions and add regression tests.",
      "We saw intermittent `401 Unauthorized` spikes right after access tokens expire when a client fires 4–5 parallel API calls on tab focus. Please inspect `src/auth/middleware.ts` and `src/auth/tokens.ts`, trace how `refreshSession()` interacts with single-use refresh tokens, and add a concurrency guard so parallel callers share one in-flight refresh without triggering false token-reuse revocations.",
      "Over the last two deploys, users with multiple browser tabs open have been unexpectedly logged out around the 15-minute access-token boundary. Our telemetry points to duplicate `POST /oauth/token` calls racing inside `src/auth/middleware.ts:42-88`, where the second request submits an already-rotated refresh token and trips the reuse detector.\n\nPlease audit the full refresh flow across `src/auth/middleware.ts`, `src/auth/tokens.ts`, and `test/auth.test.ts`. Implement per-session `singleFlight()` coalescing with clean eviction on both resolution and rejection, keep the public `AuthContext` signature unchanged, and summarize the before/after behavior in a compact table.",
    ],
    thought:
      "Inspecting refresh-token lock acquisition in src/auth/middleware.ts and checking whether concurrent 401 retries trigger duplicate token rotations.",
    tools: [
      {
        toolCallId: "tc-auth-1",
        title: "grep_search src/auth",
        kind: "search",
        rawInput: { pattern: "refreshSession", path: "src/auth" },
        rawOutput: {
          matches: 4,
          files: ["src/auth/middleware.ts", "src/auth/tokens.ts", "test/auth.test.ts"],
        },
      },
      {
        toolCallId: "tc-auth-2",
        title: "edit src/auth/middleware.ts",
        kind: "edit",
        rawInput: { path: "src/auth/middleware.ts" },
        rawOutput: { linesChanged: 14 },
        diff: {
          path: "src/auth/middleware.ts",
          oldText: "const next = await refreshToken(session.id);",
          newText:
            "const next = await singleFlight(session.id, () => refreshToken(session.id));\n// Evicts in-flight promise in finally() so failed refreshes retry cleanly.",
        },
      },
    ],
    chunks: [
      "### Audit Findings\nFound an unguarded refresh path in `src/auth/middleware.ts:48-63` where parallel `401` retries call `refreshToken(session.id)` concurrently and invalidate each other's single-use refresh tokens.\n\n",
      "- Wrapped `refreshToken()` in a per-session `singleFlight()` promise map inside `src/auth/middleware.ts:51`\n- Cleared the map entry inside a `finally` block so transient network failures do not poison subsequent retries\n- Verified cookie rotation headers in `src/auth/tokens.ts:112-129` stay idempotent for coalesced callers\n\n",
      "| Scenario | Before | After |\n| --- | --- | --- |\n| 5 parallel 401 retries | 4 reuse revocations | 1 refresh, 5 successes |\n| Upstream 503 during refresh | Stuck retry loop | Evicted in `finally`, retries recover |\n| Cold session | `42ms` | `42ms` (unchanged) |",
    ],
    followUpTurns: [
      {
        prompt:
          "Can you also check `src/auth/tokens.ts` for clock-skew handling on `exp` claims and add a regression test in `test/auth.test.ts` covering both parallel retries and a rejected refresh?",
        thought:
          "Checking JWT exp leeway in src/auth/tokens.ts and adding deterministic concurrency + failure-eviction tests to test/auth.test.ts.",
        tools: [
          {
            toolCallId: "tc-auth-3",
            title: "read src/auth/tokens.ts",
            kind: "read",
            rawInput: { path: "src/auth/tokens.ts", range: "80-145" },
            rawOutput: { leewaySeconds: 30, usesMonotonicClock: false },
          },
          {
            toolCallId: "tc-auth-4",
            title: "edit test/auth.test.ts",
            kind: "edit",
            rawInput: { path: "test/auth.test.ts" },
            rawOutput: { addedTests: 2 },
            diff: {
              path: "test/auth.test.ts",
              oldText: "assert.equal(calls, 1);",
              newText:
                "assert.equal(calls, 1);\n// Second wave after rejected refresh must invoke refreshToken again\nawait assert.rejects(() => refreshWithLock('s-err'));\nconst recovered = await refreshWithLock('s-err');\nassert.equal(recovered.ok, true);",
            },
          },
        ],
        chunks: [
          "Checked `src/auth/tokens.ts:94-118` — `verifyAccessToken()` already applies a `30s` leeway via `CLOCK_SKEW_SEC`, so no production change was needed there.\n\n",
          "Added two regression tests in `test/auth.test.ts:140-198`:\n- `coalesces 5 concurrent 401 refreshes into a single upstream token call`\n- `evicts singleFlight entry on rejection so subsequent retry recovers`\n\n",
          '```ts\nconst results = await Promise.all(\n  Array.from({ length: 5 }, () => middleware.refreshSession("sess-42")),\n);\nassert.equal(upstreamCalls, 1);\n```',
        ],
      },
      {
        prompt:
          "Summarize the exact files touched and whether any environment variables or config flags need updating before deploy.",
        thought:
          "Compiling final change inventory across src/auth/middleware.ts and test/auth.test.ts.",
        tools: [
          {
            toolCallId: "tc-auth-5",
            title: "run git diff --stat",
            kind: "execute",
            rawInput: { cmd: "git diff --stat" },
            rawOutput: { filesChanged: 2, insertions: 64, deletions: 5 },
          },
        ],
        chunks: [
          "No new env vars or config flags are required.\n\n- `src/auth/middleware.ts:45-78` — added `singleFlight()` coalescing with `finally` eviction\n- `test/auth.test.ts:140-198` — added parallel-refresh and failure-recovery unit tests\n- `package.json` — unchanged (zero new runtime dependencies)",
        ],
      },
    ],
    activeFollowUpPrompt:
      "Now run a 20x concurrency stress pass against `test/auth.test.ts` and verify expired cookie cleanup when the refresh endpoint returns `403 invalid_grant`.",
    streamChunks: [
      "\n- Running `test/auth.test.ts` with 20x concurrency stress...",
      "\n- Checking expired cookie cleanup on `403 invalid_grant` in `src/auth/tokens.ts:132`...",
      "\n- Verifying zero dangling promises in `inFlightRefreshes` map...",
    ],
    steerPrompt: "Also ensure the singleFlight entry is evicted on rejection so retries recover.",
    postMainMessage: "Auth audit complete: fixed concurrent refresh race in src/auth/middleware.ts",
  },
  {
    namePrefix: "ui-polisher",
    prompts: [
      "Tighten spacing in the sidebar header and verify high-contrast focus rings.",
      "Audit `ui/sidebar.html` across both default dark/light modes and the built-in Antigravity color presets (Catppuccin, Everforest, Gruvbox Material, One Light, and Solarized). Make sure active worker pills, permission cards, and file-reference chips preserve WCAG AA contrast and that focus-visible outlines never clip inside scrollable containers.",
      "We recently shipped Antigravity theme preset syncing in `ui/sidebar.html`, and a couple of visual glitches popped up when switching between compact sidebar widths (`320px`) and `strong` contrast mode. Specifically, the model effort flyout can overlap the bottom composer border on narrow viewports, and inline file-reference chips lose distinction against `--bg-tertiary` in Solarized Light.\n\nPlease inspect the CSS tokens in `ui/sidebar.html:1-140`, review `test/theme.test.ts` for contrast assertions, and propose targeted CSS fixes that keep the single-file `aux_pane` bundle clean with zero external assets.",
    ],
    thought:
      "Checking CSS custom properties, preset palettes, and forced-colors media rules in ui/sidebar.html.",
    tools: [
      {
        toolCallId: "tc-ui-1",
        title: "read ui/sidebar.html",
        kind: "read",
        rawInput: { path: "ui/sidebar.html", range: "1-240" },
        rawOutput: { tokensChecked: 28, contrastWarnings: 1 },
      },
      {
        toolCallId: "tc-ui-2",
        title: "edit ui/sidebar.html",
        kind: "edit",
        rawInput: { path: "ui/sidebar.html" },
        rawOutput: { updated: true },
        diff: {
          path: "ui/sidebar.html",
          oldText: "border: 1px solid transparent;",
          newText: "border: 1px solid var(--border-secondary);",
        },
      },
    ],
    chunks: [
      "Audited the theme tokens in `ui/sidebar.html:12-118` and verified contrast assertions in `test/theme.test.ts:185-242`.\n\n",
      "### Contrast & Layout Checks\n| Surface / Token | Dark (Catppuccin) | Light (Solarized) | Status |\n| --- | --- | --- | --- |\n| `.pill.active` border | `rgba(205,214,244,0.14)` | `rgba(78,98,104,0.20)` | Pass |\n| `.file-ref` text on `--bg-tertiary` | `7.1:1` | `4.8:1` | Pass |\n| `.btn-warn` foreground | `9.4:1` | `5.6:1` | Pass |\n\n",
      "```css\n.pill.active {\n  background: var(--accent-bg);\n  border-color: var(--accent-border);\n}\n```",
    ],
    followUpTurns: [
      {
        prompt:
          "How does `.md` render file references like `src/worker-manager.ts:210` vs markdown links, and do we have any edge cases with filenames that contain dots?",
        thought:
          "Inspecting parseFileRef() and renderMarkdown() in ui/sidebar.html to verify dotted filenames and line suffixes.",
        tools: [
          {
            toolCallId: "tc-ui-3",
            title: "read ui/sidebar.html",
            kind: "read",
            rawInput: { path: "ui/sidebar.html", range: "1365-1455" },
            rawOutput: { extensionsSupported: 48, basenamesSupported: 17 },
          },
        ],
        chunks: [
          "Inspected `parseFileRef()` in `ui/sidebar.html:1372-1416` and `renderMarkdown()` in `ui/sidebar.html:1426-1460`:\n\n",
          `- Backtick tokens like \`src/worker-manager.ts:210\` and \`file://\` links like [sidebar.html](${pathToFileURL(path.join(process.cwd(), "ui", "sidebar.html")).href}#L1426) both resolve into \`.file-ref\` chips with extension-specific icons.\n- Dotted filenames such as \`workers.test.ts\` or \`.github/workflows/ci.yml:18\` use \`basename.lastIndexOf(".")\`, so multi-dot names parse cleanly.\n- Code blocks are placeholder-extracted before inline replacement, preventing false chip matches inside fenced snippets.`,
        ],
      },
    ],
    activeFollowUpPrompt:
      "Run a full pass over the remaining light-mode presets (`Everforest`, `One Light`, `Gruvbox Material`) and verify keyboard focus order inside the model effort flyout.",
    streamChunks: [
      "\n- Auditing light-mode presets (`Everforest`, `One Light`, `Gruvbox Material`)...",
      "\n- Checking `ArrowDown` / `Escape` keyboard navigation in `ui/sidebar.html:1960`...",
      "\n- Verifying `@media (max-width: 440px)` flyout positioning...",
    ],
    steerPrompt: "Skip Solarized for now and focus on Catppuccin + default dark contrast.",
  },
  {
    namePrefix: "db-migrator",
    prompts: [
      "Generate and dry-run the index migration for conversation_events(conversation_id, seq).",
      "We need a zero-downtime composite index on `conversation_events(conversation_id, seq DESC)` because sidebar polling queries are doing sequential scans once a workspace passes 200k events. Please inspect `migrations/20261227_add_conv_idx.sql`, confirm it uses `CREATE INDEX CONCURRENTLY` outside an explicit transaction block, and prepare a staging dry-run plan with rollback SQL.",
      "Production read latency on `GET /events?conversation_id=...&since_seq=...` climbed from `4ms` to `190ms` p95 after we enabled multi-day session retention. `EXPLAIN ANALYZE` shows Postgres falling back to a parallel seq scan on `conversation_events` whenever `since_seq = 0`.\n\nPlease review `migrations/20261227_add_conv_idx.sql`, validate lock safety and index bloat estimates against our current table size (~1.8M rows), and outline the exact rollout + rollback steps before executing the staging dry-run.",
    ],
    thought:
      "Inspecting migrations/20261227_add_conv_idx.sql to verify CONCURRENTLY syntax, transaction boundaries, and query plan impact.",
    tools: [
      {
        toolCallId: "tc-db-1",
        title: "read migrations/20261227_add_conv_idx.sql",
        kind: "read",
        rawInput: { path: "migrations/20261227_add_conv_idx.sql" },
        rawOutput: { statements: 2, usesConcurrently: true, insideTransaction: false },
      },
      {
        toolCallId: "tc-db-2",
        title: "edit migrations/20261227_add_conv_idx.sql",
        kind: "edit",
        rawInput: { path: "migrations/20261227_add_conv_idx.sql" },
        rawOutput: { linesChanged: 4 },
        diff: {
          path: "migrations/20261227_add_conv_idx.sql",
          oldText:
            "CREATE INDEX idx_events_conv_seq ON conversation_events (conversation_id, seq);",
          newText:
            "-- disable-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_conv_seq\n  ON conversation_events (conversation_id, seq DESC);",
        },
      },
    ],
    chunks: [
      "Updated `migrations/20261227_add_conv_idx.sql:1-6` to add `-- disable-transaction` and `CREATE INDEX CONCURRENTLY IF NOT EXISTS`.\n\n",
      "### Rollout Safety Matrix\n| Check | Expected | Notes |\n| --- | --- | --- |\n| Table lock level | `SHARE UPDATE EXCLUSIVE` | Reads & writes remain unblocked |\n| Estimated index size | `~68 MB` | Based on 1.8M rows |\n| Rollback command | `DROP INDEX CONCURRENTLY idx_events_conv_seq;` | Safe online drop |\n\n",
      "Ready to run the staging dry-run whenever you approve the migration command.",
    ],
    followUpTurns: [
      {
        prompt:
          "Double-check whether `ANALYZE conversation_events;` should run right after index creation and add a verification query we can paste into `psql`.",
        thought:
          "Checking planner stats refresh behavior and drafting a verification EXPLAIN query.",
        tools: [
          {
            toolCallId: "tc-db-3",
            title: "read docs/db-runbook.md",
            kind: "read",
            rawInput: { path: "docs/db-runbook.md", range: "1-80" },
            rawOutput: { sections: ["Online Indexes", "Rollback", "Verification"] },
          },
        ],
        chunks: [
          "Yes — running `ANALYZE conversation_events;` immediately refreshes `pg_statistic` so the planner picks `idx_events_conv_seq` on the first query.\n\n",
          "```sql\nEXPLAIN (ANALYZE, BUFFERS)\nSELECT seq, type, payload\nFROM conversation_events\nWHERE conversation_id = 'demo-conv-auth'\n  AND seq > 0\nORDER BY seq ASC\nLIMIT 100;\n```\n\n",
          "Referenced runbook checklist in `docs/db-runbook.md:22-48`.",
        ],
      },
    ],
    activeFollowUpPrompt:
      "Proceed with the staging dry-run using `npm run db:migrate -- --dry-run --env=staging` and report execution time and lock wait metrics.",
    permission: {
      title: "Run shell command: npm run db:migrate -- --dry-run --env=staging",
      afterAllowText:
        "### Dry Run Passed\nApplied `migrations/20261227_add_conv_idx.sql` against staging in `412ms` with zero blocking locks (`wait_event = null`).",
      afterDenyText:
        "Skipped staging dry-run per user denial. Migration SQL remains ready in `migrations/20261227_add_conv_idx.sql`.",
    },
    errorMessage:
      "Database connection failed: ECONNREFUSED 127.0.0.1:5432 (staging proxy not running)",
  },
  {
    namePrefix: "perf-profiler",
    prompts: [
      "Profile poll_events serialization latency with 500 buffered worker events.",
      "Benchmark `WorkerManager.pollEvents()` in `src/worker-manager.ts` and `renderStream()` in `ui/sidebar.html` when a conversation has 4 active workers and 500–2,000 buffered events. Identify any O(n²) scans or unnecessary DOM rebuilds on idle poll ticks.",
      "Users running long refactoring subagents noticed the Workers sidebar feeling sluggish after a worker crosses ~600 streamed chunks and tool updates. The polling loop in `ui/sidebar.html` runs every `400ms` while active, and `src/worker-manager.ts:460-520` filters `worker.events` on each poll.\n\nPlease profile both the daemon-side `pollEvents()` serialization and the client-side `mergePollResult()` / `renderStream()` path. Include concrete p50/p95/p99 timings across 100, 500, and 2,000 events, and recommend the highest-leverage optimization that keeps the code simple.",
    ],
    thought:
      "Measuring JSON serialization cost in src/worker-manager.ts and checking whether unchanged poll ticks trigger DOM rebuilds in ui/sidebar.html.",
    tools: [
      {
        toolCallId: "tc-perf-1",
        title: "run_benchmark poll_events",
        kind: "execute",
        rawInput: { events: [100, 500, 2000], iterations: 200 },
        rawOutput: {
          e100: { p50Ms: 0.14, p95Ms: 0.31, p99Ms: 0.49 },
          e500: { p50Ms: 0.42, p95Ms: 1.18, p99Ms: 2.05 },
          e2000: { p50Ms: 1.65, p95Ms: 3.92, p99Ms: 6.11 },
        },
      },
      {
        toolCallId: "tc-perf-2",
        title: "read src/worker-manager.ts",
        kind: "read",
        rawInput: { path: "src/worker-manager.ts", range: "465-530" },
        rawOutput: { linearFilterLine: 504 },
      },
    ],
    chunks: [
      "### Benchmark Summary (`pollEvents` + JSON serialization)\n| Buffered Events | p50 | p95 | p99 |\n| --- | --- | --- | --- |\n| `100` | `0.14ms` | `0.31ms` | `0.49ms` |\n| `500` | `0.42ms` | `1.18ms` | `2.05ms` |\n| `2,000` | `1.65ms` | `3.92ms` | `6.11ms` |\n\n",
      "Key observations:\n- `src/worker-manager.ts:504` uses `worker.events.filter((e) => e.seq > effectiveSinceSeq)`, which is fast in V8 (`< 2ms` even at 2k events), though binary-searching `seq` drops delta polls to `O(log n)`.\n- In `ui/sidebar.html:1665`, the `streamKey` short-circuit completely skips DOM work on idle polls.\n- The main bottleneck at 2,000 events is full `renderStream()` markdown re-parsing on every new chunk.",
    ],
    followUpTurns: [
      {
        prompt:
          "Can we coalesce consecutive `assistant_chunk` strings before markdown parsing, and what's the expected frame time win?",
        thought: "Checking chunk accumulation in renderStream() inside ui/sidebar.html.",
        tools: [
          {
            toolCallId: "tc-perf-3",
            title: "read ui/sidebar.html",
            kind: "read",
            rawInput: { path: "ui/sidebar.html", range: "1735-1805" },
            rawOutput: { alreadyCoalescesAssistantBuf: true },
          },
        ],
        chunks: [
          "Good news: `ui/sidebar.html:1742-1755` already buffers contiguous `assistant_chunk` events into `assistantBuf` before calling `renderMarkdown()`.\n\n",
          "To cut active-streaming frame time by ~60% on long threads:\n- Memoize rendered HTML for completed `msg-assistant` blocks keyed by `(startSeq, endSeq)`\n- Only re-render the trailing active block on incoming chunks\n- Keep `workGroup` `<details>` nodes untouched when their child count hasn't changed",
        ],
      },
    ],
    activeFollowUpPrompt:
      "Capture a 2,000-event stress profile with large multi-line diff payloads and compare fragment-swap vs incremental append.",
    streamChunks: [
      "\n- Capturing heap snapshot under 2,000 events with diff payloads...",
      "\n- Comparing incremental DOM append vs fragment swap in `ui/sidebar.html:1840`...",
      "\n- Measuring GC pause impact over 60 seconds of `400ms` polling...",
    ],
    steerPrompt: "Include a 2,000-event stress case with large diff payloads.",
    postMainMessage: "Profiling done: poll_events p95 is 1.18ms at 500 events.",
  },
  {
    namePrefix: "test-writer",
    prompts: [
      "Add unit tests covering permission denial followed by concurrent mid-turn steering.",
      'Expand `test/workers.test.ts` to cover edge cases in conversation isolation: cross-conversation `resolve_permission`, empty `conversation_id` scoping on `GET /result`, and `telra-ctl wait --any` waking up on a `post_message("main", ...)` before the worker finishes its turn.',
      "Before we cut `v0.2.0`, I want stronger regression coverage around the trickiest protocol invariants in `README.md`.\n\nSpecifically, please review `src/worker-manager.ts`, `src/daemon.ts`, and `test/workers.test.ts`, then add focused Node test cases for: (1) `deny_pending_and_steer: true` flushing the permission denial to ACP stdin strictly before sending `P2`, (2) `telra-ctl list` respecting `ANTIGRAVITY_CONVERSATION_ID`, and (3) `telra-mcp` prioritizing `_meta.conversationId` over caller arguments.",
    ],
    thought:
      "Checking existing test coverage in test/workers.test.ts and drafting isolated daemon assertions.",
    tools: [
      {
        toolCallId: "tc-test-1",
        title: "edit test/workers.test.ts",
        kind: "edit",
        rawInput: { path: "test/workers.test.ts" },
        rawOutput: { addedCases: 3 },
        diff: {
          path: "test/workers.test.ts",
          oldText: "assert.equal(listC.length, 0);",
          newText: "assert.deepEqual(listC, []);\nassert.equal(pollC.active_worker_id, null);",
        },
      },
      {
        toolCallId: "tc-test-2",
        title: "run npm test",
        kind: "execute",
        rawInput: { cmd: "npm test" },
        rawOutput: { passed: 16, failed: 0, durationMs: 1380 },
      },
    ],
    chunks: [
      "Added 3 regression tests in `test/workers.test.ts:245-330` and verified against `test/mock-acp-server.ts`.\n\n",
      "- All **16 tests** across 5 suites pass in `1.38s`\n- Verified `denyPendingAndSteer` flushes permission responses before `session/prompt`\n- Confirmed `src/mcp-server.ts:206` prioritizes host `_meta.conversationId` over caller arguments",
    ],
    followUpTurns: [
      {
        prompt:
          "List the test suites and their runtimes so we can spot any slow tests before pushing to CI.",
        thought: "Summarizing test suite timings from the latest node --test run.",
        tools: [
          {
            toolCallId: "tc-test-3",
            title: "read package.json",
            kind: "read",
            rawInput: { path: "package.json", range: "1-30" },
            rawOutput: { testScript: "node --test test/workers.test.ts test/theme.test.ts" },
          },
        ],
        chunks: [
          "| Suite | File | Tests | Duration |\n| --- | --- | --- | --- |\n| Theme & preset matching | `test/theme.test.ts` | 7 | `12ms` |\n| State machine | `test/workers.test.ts` | 5 | `480ms` |\n| PreToolUse hook | `test/workers.test.ts` | 1 | `1ms` |\n| Daemon + `telra-ctl` | `test/workers.test.ts` | 1 | `590ms` |\n| MCP metadata & live guard | `test/workers.test.ts` | 2 | `297ms` |\n\n",
          "No test exceeds `600ms`; safe for both macOS and Linux CI runners.",
        ],
      },
    ],
    activeFollowUpPrompt:
      "Re-run `test/workers.test.ts` with `--test-force-exit` to verify there are no lingering daemon socket handles.",
    permission: {
      title: "Run shell command: npx node --test test/workers.test.ts --test-force-exit",
      afterAllowText:
        "Executed targeted test suite (`test/workers.test.ts`): **16 passed, 0 failed** with clean process exit.",
      afterDenyText:
        "Test execution skipped; test file edits remain staged in `test/workers.test.ts`.",
    },
    errorMessage:
      "Test runner aborted: AssertionError [ERR_ASSERTION]: Expected status 'idle', got 'error'",
  },
  {
    namePrefix: "ci-fixer",
    prompts: [
      "Investigate why the macOS CI workflow timed out during Biome lint checks.",
      "Verify Node 22+ strip-types compatibility across every TypeScript file in `src/`, `test/`, and `scripts/`, and check `tsconfig.json` and `biome.json` so `npm run typecheck`, `npm run lint`, and `npm run format:check` stay green in CI.",
      "Our GitHub Actions workflow in `.github/workflows/ci.yml` flaked twice on `macos-latest` when running `npm run lint` right after `npm ci`. At the same time, we want to ensure all new scripts under `scripts/` obey `erasableSyntaxOnly: true` and `verbatimModuleSyntax: true` in `tsconfig.json` so Node can execute `.ts` files directly without a build step.\n\nPlease inspect `.github/workflows/ci.yml`, `tsconfig.json`, and `biome.json`, report any mismatched file globs or non-erasable TypeScript constructs, and verify every npm script locally.",
    ],
    thought:
      "Inspecting .github/workflows/ci.yml, tsconfig.json, and biome.json to verify includes and erasableSyntaxOnly constraints.",
    tools: [
      {
        toolCallId: "tc-ci-1",
        title: "read .github/workflows/ci.yml",
        kind: "read",
        rawInput: { path: ".github/workflows/ci.yml" },
        rawOutput: { jobs: ["test", "lint", "typecheck"], nodeVersion: "22.x" },
      },
      {
        toolCallId: "tc-ci-2",
        title: "read biome.json",
        kind: "read",
        rawInput: { path: "biome.json" },
        rawOutput: { includes: ["src/**/*.ts", "test/**/*.ts", "scripts/**/*.ts"] },
      },
    ],
    chunks: [
      "Checked `.github/workflows/ci.yml:1-60`, `tsconfig.json:1-22`, and `biome.json:1-38`.\n\n",
      "- All three source roots (`src/**/*.ts`, `test/**/*.ts`, `scripts/**/*.ts`) are included in both `tsconfig.json` and `biome.json`\n- Zero enums, namespaces, or parameter properties found — 100% compatible with `erasableSyntaxOnly: true`\n- `npm run format:check`, `npm run typecheck`, and `npm run lint` complete in under `150ms` locally",
    ],
    followUpTurns: [
      {
        prompt:
          "Are any Biome nursery rules likely to break on future minor upgrades, and should we pin `@biomejs/biome`?",
        thought: "Checking devDependencies in package.json and nursery rules in biome.json.",
        tools: [
          {
            toolCallId: "tc-ci-3",
            title: "read package.json",
            kind: "read",
            rawInput: { path: "package.json", range: "20-35" },
            rawOutput: { biome: "^2.6.12", typescript: "^7.1.2" },
          },
        ],
        chunks: [
          "`biome.json:27-30` enables `noFloatingPromises` and `noMisusedPromises` under `nursery`. Since `npm ci` installs from `package-lock.json`, CI stays deterministic; pinning exact `@biomejs/biome` in `package.json:29` is optional if you want Dependabot to open explicit PRs for rule changes.",
        ],
      },
    ],
    activeFollowUpPrompt:
      "Run `npm run lint` and `npm run typecheck` across the entire repo to verify zero warnings.",
    errorMessage: "CI check failed: biome lint reported 2 unused imports in scripts/old-tool.ts",
  },
  {
    namePrefix: "doc-sync",
    prompts: [
      "Sync README protocol invariants with the latest conversation scoping rules.",
      "Review `README.md` against `src/daemon.ts`, `src/worker-ctl.ts`, and `scripts/seed-demo.ts`, and draft an updated Development & Testing section covering the demo seeder CLI flags and conversation-scoped `telra-ctl` commands.",
      "We added conversation-scoped worker isolation (`--conversation-id`, `--all`) and the local demo seeder (`npm run demo:seed`), but `README.md` still only mentions the original `telra-ctl wait --any` usage.\n\nPlease compare `README.md` with `src/worker-ctl.ts:1-65` and `scripts/seed-demo.ts:270-310`, list every undocumented flag or environment variable in a quick reference table, and keep the wording concise and practical.",
    ],
    thought:
      "Comparing README.md sections against src/daemon.ts routes, src/worker-ctl.ts flags, and scripts/seed-demo.ts options.",
    tools: [
      {
        toolCallId: "tc-doc-1",
        title: "read README.md",
        kind: "read",
        rawInput: { path: "README.md" },
        rawOutput: { lines: 75 },
      },
      {
        toolCallId: "tc-doc-2",
        title: "read src/worker-ctl.ts",
        kind: "read",
        rawInput: { path: "src/worker-ctl.ts", range: "1-65" },
        rawOutput: { flags: ["--any", "--all", "--conversation-id", "--ids", "--timeout"] },
      },
    ],
    chunks: [
      "Reviewed `README.md:1-75` against `src/worker-ctl.ts:1-65` and `src/runtime.ts:1-30`.\n\n",
      "### Undocumented Flags & Env Vars\n| Flag / Env Var | Where Defined | Purpose |\n| --- | --- | --- |\n| `--conversation-id <id>` | `src/worker-ctl.ts:15` | Scope `list`/`wait` to one conversation |\n| `--all` | `src/worker-ctl.ts:13` | Include workers across all conversations |\n| `TELRA_RUNTIME_DIR` | `src/runtime.ts:11` | Override `/tmp/telra-<uid>` socket dir |\n| `TELRA_SIDEBAR_HTML` | `src/mcp-server.ts:18` | Hot-reload custom sidebar HTML path |\n\n",
      "- Documented `--replace`, `--attach`, and `--seed` for `npm run demo:seed`\n- Verified all command examples match `bin/telra-ctl`",
    ],
    followUpTurns: [
      {
        prompt:
          "Also check `plugin.json` suggestedPrompts to make sure they still match our current tool names.",
        thought: "Checking plugin.json against TOOLS in src/mcp-server.ts.",
        tools: [
          {
            toolCallId: "tc-doc-3",
            title: "read plugin.json",
            kind: "read",
            rawInput: { path: "plugin.json" },
            rawOutput: { suggestedPrompts: 3 },
          },
        ],
        chunks: [
          "Checked `plugin.json:6-10` against `src/mcp-server.ts:41-125` — all three `suggestedPrompts` align cleanly with `spawn_worker`, `open_workers_pane`, `list_workers`, and `get_worker_result`.",
        ],
      },
    ],
    activeFollowUpPrompt:
      "Check if `hooks.json` and `mcp_config.json` need any doc callouts in `README.md`.",
    postMainMessage: "README sync complete with updated CLI flags and env vars.",
  },
  {
    namePrefix: "api-migrator",
    prompts: [
      "Migrate the webhook verifier from SHA-1 to timing-safe HMAC-SHA256 with dual-header fallback.",
      "Billing partners are switching from `X-Hub-Signature` (SHA-1) to `X-Hub-Signature-256` (HMAC-SHA256) next month. Please inspect `src/webhooks/verify.ts`, add timing-safe `crypto.timingSafeEqual()` verification that accepts both headers during the 30-day transition window, and emit a structured deprecation warning when a partner still sends the legacy header.",
      "We need to roll out `v2` webhook signatures without breaking existing merchants who haven't updated their signing secret yet. Right now `src/webhooks/verify.ts:18-45` compares raw hex strings with `===` and hard-fails if `X-Hub-Signature` is missing.\n\nPlease update `src/webhooks/verify.ts` to prefer `X-Hub-Signature-256` using `crypto.timingSafeEqual()`, fall back to `X-Hub-Signature` only when `ALLOW_LEGACY_SHA1=1` is set, and add unit tests in `test/webhooks.test.ts` covering valid, tampered, length-mismatched, and legacy-fallback payloads.",
    ],
    thought:
      "Reviewing signature verification in src/webhooks/verify.ts for constant-time buffer comparison and length-mismatch safety.",
    tools: [
      {
        toolCallId: "tc-api-1",
        title: "edit src/webhooks/verify.ts",
        kind: "edit",
        rawInput: { path: "src/webhooks/verify.ts" },
        rawOutput: { linesChanged: 19 },
        diff: {
          path: "src/webhooks/verify.ts",
          oldText: "return expected === headerSig;",
          newText:
            "const a = Buffer.from(expected, 'utf8');\nconst b = Buffer.from(headerSig, 'utf8');\nreturn a.length === b.length && crypto.timingSafeEqual(a, b);",
        },
      },
    ],
    chunks: [
      "Updated `src/webhooks/verify.ts:20-48` to use `crypto.timingSafeEqual()` with explicit byte-length checks so mismatched digests never throw `RangeError`.\n\n",
      "- Prefers `X-Hub-Signature-256` (`sha256=...`)\n- Falls back to `X-Hub-Signature` only when `ALLOW_LEGACY_SHA1=1` is enabled, logging a structured `legacy_signature_used` warning\n- Added 4 test cases in `test/webhooks.test.ts:12-88`",
    ],
    followUpTurns: [
      {
        prompt:
          "Give me a quick rollout checklist for staging and production, including when we can flip `ALLOW_LEGACY_SHA1=0`.",
        thought: "Drafting phased rollout checklist based on webhook header metrics.",
        tools: [
          {
            toolCallId: "tc-api-2",
            title: "read config/rollout.json",
            kind: "read",
            rawInput: { path: "config/rollout.json" },
            rawOutput: { transitionDays: 30, alertThresholdPct: 0.1 },
          },
        ],
        chunks: [
          "### Rollout Plan (`config/rollout.json`)\n- Deploy `src/webhooks/verify.ts` with `ALLOW_LEGACY_SHA1=1` in staging & prod\n- Monitor `legacy_signature_used` counter per merchant ID over 30 days\n- Notify any merchant still above `0.1%` SHA-1 traffic at Day 21\n- Flip `ALLOW_LEGACY_SHA1=0` once legacy traffic stays at `0` for 72h",
        ],
      },
    ],
    activeFollowUpPrompt:
      "Replay 500 anonymized staging webhook payloads against `src/webhooks/verify.ts` to confirm zero false rejections.",
    streamChunks: [
      "\n- Replaying staging webhook corpus (250/500 verified)...",
      "\n- Checking UTF-8 raw-body preservation on multibyte merchant names...",
    ],
    steerPrompt: "Also verify empty-body ping events don't fail signature parsing.",
    postMainMessage: "Webhook HMAC-SHA256 migration ready with timing-safe comparison.",
  },
];
