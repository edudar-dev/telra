import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startDaemon } from "../src/daemon.ts";
import {
  daemonHttpRequest,
  getRuntimeDir,
  isProcessAlive,
  probeDaemonHealth,
  readRuntimeInfo,
} from "../src/runtime.ts";
import type { WorkerMode, WorkerStatus, WorkerSummary } from "../src/types.ts";
import type { WorkerManager } from "../src/worker-manager.ts";
import type { DemoScenario, DemoToolStep } from "./demo-acp-server.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEMO_ACP_SCRIPT = path.join(__dirname, "demo-acp-server.ts");

interface ModelSpec {
  id: string;
  efforts: readonly string[];
}

const MODELS: readonly ModelSpec[] = [
  { id: "gemini-neon", efforts: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-carbon", efforts: ["low", "medium", "high"] },
  { id: "gemini-helium", efforts: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-hydrogen", efforts: ["low", "medium", "high", "xhigh"] },
];

const MODES: readonly WorkerMode[] = ["default", "accept-edits", "auto", "plan"];

const CONVERSATION_TOPICS = [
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

type TargetState = "idle" | "running" | "steering" | "needs_permission" | "error" | "closed";

interface WorkerBlueprint {
  namePrefix: string;
  prompts: readonly string[];
  thought: string;
  tools: DemoToolStep[];
  chunks: readonly string[];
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

const WORKER_BLUEPRINTS: readonly WorkerBlueprint[] = [
  {
    namePrefix: "auth-auditor",
    prompts: [
      "Audit the session refresh middleware for race conditions and add regression tests.",
      "Review OAuth token rotation paths and verify concurrent refresh locking.",
    ],
    thought:
      "Inspecting refresh-token lock acquisition and checking whether concurrent 401 retries trigger duplicate rotations.",
    tools: [
      {
        toolCallId: "tc-auth-1",
        title: "grep_search src/auth",
        kind: "search",
        rawInput: { pattern: "refreshSession", path: "src/auth" },
        rawOutput: { matches: 4, files: ["src/auth/middleware.ts", "src/auth/tokens.ts"] },
      },
      {
        toolCallId: "tc-auth-2",
        title: "edit src/auth/middleware.ts",
        kind: "edit",
        rawInput: { path: "src/auth/middleware.ts" },
        rawOutput: { linesChanged: 6 },
        diff: {
          path: "src/auth/middleware.ts",
          oldText: "const next = await refreshToken(session.id);",
          newText: "const next = await singleFlight(session.id, () => refreshToken(session.id));",
        },
      },
    ],
    chunks: [
      "### Findings\nFound an unguarded refresh path in `src/auth/middleware.ts` where parallel requests can rotate the same refresh token twice.\n\n",
      "- Wrapped `refreshToken()` in a per-session `singleFlight` promise cache\n- Added a concurrency test simulating 5 parallel 401 retries\n",
    ],
    streamChunks: [
      "\n- Re-running `test/auth.test.ts` with 20x concurrency stress...",
      "\n- Checking expired cookie cleanup on failed refresh...",
    ],
    steerPrompt: "Also ensure the singleFlight entry is evicted on rejection so retries recover.",
    postMainMessage: "Auth audit complete: fixed concurrent refresh race in src/auth/middleware.ts",
  },
  {
    namePrefix: "ui-polisher",
    prompts: [
      "Tighten spacing in the sidebar header and verify high-contrast focus rings.",
      "Check dark and light preset contrast ratios across status badges and buttons.",
    ],
    thought:
      "Checking CSS custom properties and forced-colors media rules for focus-visible and warning buttons.",
    tools: [
      {
        toolCallId: "tc-ui-1",
        title: "read ui/sidebar.html",
        kind: "read",
        rawInput: { path: "ui/sidebar.html", range: "1-240" },
        rawOutput: { tokensChecked: 24, contrastWarnings: 1 },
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
      "Updated the sidebar pill border token and verified `strong` contrast mode meets 4.5:1 across all status dots.\n\n",
      "```css\n.pill.active {\n  border-color: var(--border-secondary);\n}\n```",
    ],
    streamChunks: [
      "\n- Auditing light-mode presets (Catppuccin, Everforest, One Light)...",
      "\n- Verifying keyboard navigation order in the model popover...",
    ],
    steerPrompt: "Skip Solarized for now and focus on Catppuccin + default dark contrast.",
  },
  {
    namePrefix: "db-migrator",
    prompts: [
      "Generate and dry-run the index migration for conversation_events(conversation_id, seq).",
      "Prepare the zero-downtime backfill script for worker_sessions metadata.",
    ],
    thought:
      "Need to verify the migration plan against the staging schema before executing the dry-run command.",
    tools: [
      {
        toolCallId: "tc-db-1",
        title: "read migrations/20261227_add_conv_idx.sql",
        kind: "read",
        rawInput: { path: "migrations/20261227_add_conv_idx.sql" },
        rawOutput: { statements: 2, usesConcurrently: true },
      },
    ],
    chunks: [
      "Prepared `CREATE INDEX CONCURRENTLY idx_events_conv_seq` and verified zero table locks.",
    ],
    permission: {
      title: "Run shell command: npm run db:migrate -- --dry-run --env=staging",
      afterAllowText:
        "### Dry Run Passed\nApplied `20261227_add_conv_idx.sql` against staging in `412ms` with zero blocking locks.",
      afterDenyText:
        "Skipped staging dry-run per user denial. Migration SQL is ready in `migrations/20261227_add_conv_idx.sql`.",
    },
    errorMessage:
      "Database connection failed: ECONNREFUSED 127.0.0.1:5432 (staging proxy not running)",
  },
  {
    namePrefix: "perf-profiler",
    prompts: [
      "Profile poll_events serialization latency with 500 buffered worker events.",
      "Benchmark event delta merging and identify unnecessary DOM re-renders.",
    ],
    thought:
      "Measuring JSON serialization cost and checking whether unchanged poll ticks trigger full stream rebuilds.",
    tools: [
      {
        toolCallId: "tc-perf-1",
        title: "run_benchmark poll_events",
        kind: "execute",
        rawInput: { events: 500, iterations: 200 },
        rawOutput: { p50Ms: 0.42, p95Ms: 1.18, p99Ms: 2.05 },
      },
    ],
    chunks: [
      "### Benchmark Summary\n- **p50:** `0.42ms`\n- **p95:** `1.18ms`\n- **p99:** `2.05ms`\n\n",
      "The `streamKey` short-circuit prevents DOM churn on idle polls.",
    ],
    streamChunks: [
      "\n- Capturing heap snapshot under 2,000 events...",
      "\n- Comparing incremental DOM append vs fragment swap...",
    ],
    steerPrompt: "Include a 2,000-event stress case with large diff payloads.",
    postMainMessage: "Profiling done: poll_events p95 is 1.18ms at 500 events.",
  },
  {
    namePrefix: "test-writer",
    prompts: [
      "Add unit tests covering permission denial followed by concurrent mid-turn steering.",
      "Expand conversation isolation tests for worker-ctl and MCP _meta precedence.",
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
        rawOutput: { passed: 14, failed: 0, durationMs: 1380 },
      },
    ],
    chunks: [
      "Added 3 regression tests in `test/workers.test.ts`.\n\n- All **14 tests** pass in `1.38s`\n- Zero lint or typecheck warnings",
    ],
    permission: {
      title: "Run shell command: npx node --test test/workers.test.ts --test-force-exit",
      afterAllowText: "Executed targeted test suite: 14 passed, 0 failed.",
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
      "Verify Node 22 strip-types compatibility across all TypeScript entrypoints.",
    ],
    thought:
      "Inspecting .github/workflows/ci.yml and verifying tsconfig erasableSyntaxOnly constraints.",
    tools: [
      {
        toolCallId: "tc-ci-1",
        title: "read .github/workflows/ci.yml",
        kind: "read",
        rawInput: { path: ".github/workflows/ci.yml" },
        rawOutput: { jobs: ["test", "lint", "typecheck"] },
      },
    ],
    chunks: [
      "Checked `.github/workflows/ci.yml` and ran local `npm run typecheck` + `npm run lint`.\n\n- All jobs use `node >= 22.6`\n- No non-erasable TypeScript syntax detected",
    ],
    errorMessage: "CI check failed: biome lint reported 2 unused imports in scripts/old-tool.ts",
  },
  {
    namePrefix: "doc-sync",
    prompts: [
      "Sync README protocol invariants with the latest conversation scoping rules.",
      "Document the new CLI flags and environment variables in README.md.",
    ],
    thought: "Comparing README.md sections against src/daemon.ts routes and bin/worker-ctl flags.",
    tools: [
      {
        toolCallId: "tc-doc-1",
        title: "read README.md",
        kind: "read",
        rawInput: { path: "README.md" },
        rawOutput: { lines: 75 },
      },
    ],
    chunks: [
      "Reviewed `README.md` against `src/daemon.ts` and `src/worker-ctl.ts`.\n\n- Documented `--conversation-id` and `--all` flags\n- Added example commands for local demo testing",
    ],
    postMainMessage: "README sync complete with updated CLI flags.",
  },
];

export interface SeedCliOptions {
  conversations: number;
  conversationIds: string[];
  minWorkers: number;
  maxWorkers: number;
  seed: number;
  runtimeDir: string;
  replace: boolean;
  attach: boolean;
  json: boolean;
}

export interface SeededWorkerInfo {
  worker_id: string;
  conversation_id: string;
  name: string;
  model: string;
  thought_level: string;
  mode: WorkerMode;
  target_state: TargetState;
  status: WorkerStatus;
}

export interface SeedSummary {
  seed: number;
  runtime_dir: string;
  transport: string;
  endpoint: string;
  conversations: Array<{
    conversation_id: string;
    workers: SeededWorkerInfo[];
  }>;
}

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  const idx = Math.floor(rng() * items.length);
  const item = items[idx] ?? items[0];
  if (item === undefined) {
    throw new Error("Cannot pick from an empty array");
  }
  return item;
}

function randInt(rng: () => number, min: number, max: number): number {
  if (max <= min) return min;
  return min + Math.floor(rng() * (max - min + 1));
}

function parsePositiveInt(raw: string | undefined, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${flag} must be a positive integer (got "${raw ?? ""}")`);
  }
  return n;
}

function parseNonNegativeInt(raw: string | undefined, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`${flag} must be a non-negative integer (got "${raw ?? ""}")`);
  }
  return n;
}

function requireFlagValue(raw: string | undefined, flag: string): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || trimmed.startsWith("-")) {
    throw new Error(`${flag} requires a value`);
  }
  return trimmed;
}

function usage(): void {
  process.stderr.write(
    [
      "Usage:",
      "  node scripts/seed-demo.ts [options]",
      "",
      "Options:",
      "  --conversations <n>      Number of random demo conversations (default: 3)",
      "  --conversation-id <id>   Explicit conversation ID to populate (repeatable)",
      "  --workers <n>            Exact number of workers per conversation",
      "  --min-workers <n>        Minimum random workers per conversation (default: 2)",
      "  --max-workers <n>        Maximum random workers per conversation (default: 4)",
      "  --seed <n>               Numeric PRNG seed for reproducible output",
      "  --runtime-dir <dir>      Target daemon runtime dir (default: TETHER_RUNTIME_DIR or /tmp/tether-<uid>)",
      "  --replace                Stop any existing daemon in runtime-dir before starting demo daemon",
      "  --attach                 Populate into an already-running daemon without starting a new one",
      "  --json                   Print seeded summary as JSON",
      "  -h, --help               Show this help",
      "",
      "Examples:",
      "  npm run demo:seed -- --replace",
      "  npm run demo:seed -- --conversation-id conv-local-test --workers 4 --seed 42 --replace",
      "  npm run demo:seed -- --runtime-dir /tmp/tether-demo --conversations 4",
      "",
    ].join("\n"),
  );
}

function parseArgs(argv: string[]): SeedCliOptions {
  let conversations: number | null = null;
  const conversationIds: string[] = [];
  let minWorkers = 2;
  let maxWorkers = 4;
  let seed = Math.floor(Date.now() % 1_000_000);
  let runtimeDir = getRuntimeDir();
  let replace = false;
  let attach = false;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    const next = argv[i + 1];

    if (arg === "-h" || arg === "--help") {
      usage();
      process.exit(0);
    } else if (arg === "--conversations") {
      conversations = parsePositiveInt(next, "--conversations");
      i++;
    } else if (arg.startsWith("--conversations=")) {
      conversations = parsePositiveInt(arg.slice(16), "--conversations");
    } else if (arg === "--conversation-id") {
      conversationIds.push(requireFlagValue(next, "--conversation-id"));
      i++;
    } else if (arg.startsWith("--conversation-id=")) {
      conversationIds.push(requireFlagValue(arg.slice(18), "--conversation-id"));
    } else if (arg === "--workers") {
      const exact = parsePositiveInt(next, "--workers");
      minWorkers = exact;
      maxWorkers = exact;
      i++;
    } else if (arg.startsWith("--workers=")) {
      const exact = parsePositiveInt(arg.slice(10), "--workers");
      minWorkers = exact;
      maxWorkers = exact;
    } else if (arg === "--min-workers") {
      minWorkers = parsePositiveInt(next, "--min-workers");
      i++;
    } else if (arg.startsWith("--min-workers=")) {
      minWorkers = parsePositiveInt(arg.slice(14), "--min-workers");
    } else if (arg === "--max-workers") {
      maxWorkers = parsePositiveInt(next, "--max-workers");
      i++;
    } else if (arg.startsWith("--max-workers=")) {
      maxWorkers = parsePositiveInt(arg.slice(14), "--max-workers");
    } else if (arg === "--seed") {
      seed = parseNonNegativeInt(next, "--seed");
      i++;
    } else if (arg.startsWith("--seed=")) {
      seed = parseNonNegativeInt(arg.slice(7), "--seed");
    } else if (arg === "--runtime-dir") {
      runtimeDir = path.resolve(requireFlagValue(next, "--runtime-dir"));
      i++;
    } else if (arg.startsWith("--runtime-dir=")) {
      runtimeDir = path.resolve(requireFlagValue(arg.slice(14), "--runtime-dir"));
    } else if (arg === "--replace") {
      replace = true;
    } else if (arg === "--attach") {
      attach = true;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (replace && attach) {
    throw new Error("--replace and --attach cannot be used together");
  }
  if (minWorkers > maxWorkers) {
    maxWorkers = minWorkers;
  }

  const cleanedIds = conversationIds.filter(Boolean);
  const effectiveConversations = conversations ?? (cleanedIds.length > 0 ? cleanedIds.length : 3);

  return {
    conversations: effectiveConversations,
    conversationIds: cleanedIds,
    minWorkers,
    maxWorkers,
    seed,
    runtimeDir,
    replace,
    attach,
    json,
  };
}

interface PlannedWorker {
  conversationId: string;
  name: string;
  model: string;
  thoughtLevel: string;
  mode: WorkerMode;
  prompt: string;
  targetState: TargetState;
  steerPrompt?: string;
  scenario: DemoScenario;
}

function buildDemoPlan(options: SeedCliOptions): {
  conversationIds: string[];
  workers: PlannedWorker[];
  scenariosByPrompt: Record<string, DemoScenario>;
} {
  const rng = createRng(options.seed);
  const conversationIds: string[] = [...options.conversationIds];

  const usedTopics = new Set<string>();
  while (conversationIds.length < options.conversations) {
    const topic = pick(rng, CONVERSATION_TOPICS);
    const suffix = Math.floor(rng() * 0xffff)
      .toString(16)
      .padStart(4, "0");
    const slug = usedTopics.has(topic) ? `${topic}-${suffix}` : topic;
    usedTopics.add(topic);
    conversationIds.push(`demo-conv-${slug}`);
  }

  // Ensure each conversation gets a rich mix of statuses on its first few workers.
  const statePool: readonly TargetState[] = [
    "idle",
    "running",
    "needs_permission",
    "steering",
    "error",
    "closed",
  ];

  const workers: PlannedWorker[] = [];
  const scenariosByPrompt: Record<string, DemoScenario> = {};
  let globalIdx = 1;

  for (let cIdx = 0; cIdx < conversationIds.length; cIdx++) {
    const convId = conversationIds[cIdx];
    if (!convId) continue;
    const count = randInt(rng, options.minWorkers, options.maxWorkers);
    const usedNames = new Set<string>();

    for (let wIdx = 0; wIdx < count; wIdx++) {
      const blueprint = pick(rng, WORKER_BLUEPRINTS);
      const modelSpec = pick(rng, MODELS);
      const thoughtLevel = pick(rng, modelSpec.efforts);
      const mode = pick(rng, MODES);

      // Guarantee variety: first worker idle, second running or needs_permission, rest random.
      let targetState: TargetState;
      if (wIdx === 0) {
        targetState = "idle";
      } else if (wIdx === 1) {
        targetState = cIdx % 2 === 0 ? "needs_permission" : "running";
      } else if (wIdx === 2) {
        targetState = cIdx % 2 === 0 ? "running" : "steering";
      } else {
        targetState = pick(rng, statePool);
      }

      let name = blueprint.namePrefix;
      if (usedNames.has(name)) {
        name = `${blueprint.namePrefix}-${wIdx + 1}`;
      }
      usedNames.add(name);

      const basePrompt = pick(rng, blueprint.prompts);
      // Make prompt unique per worker so scenario lookup stays 1:1 without adding ugly tags.
      const prompt =
        scenariosByPrompt[basePrompt] !== undefined
          ? `${basePrompt} (scope: ${convId.replace(/^demo-conv-/, "")} #${globalIdx})`
          : basePrompt;
      globalIdx++;

      const behavior: DemoScenario["behavior"] =
        targetState === "steering" ? "running" : targetState === "closed" ? "idle" : targetState;

      const tools: DemoToolStep[] = blueprint.tools.map((t, tIdx) => ({
        ...t,
        toolCallId: `${t.toolCallId}-${globalIdx}-${tIdx}`,
        finalStatus:
          targetState === "error" && tIdx === blueprint.tools.length - 1 ? "failed" : "completed",
      }));

      const scenario: DemoScenario = {
        behavior,
        thought: blueprint.thought,
        tools,
        chunks: [...blueprint.chunks],
        ...(blueprint.streamChunks ? { streamChunks: [...blueprint.streamChunks] } : {}),
        ...(targetState === "needs_permission" && blueprint.permission
          ? {
              permission: {
                toolCallId: `perm-${globalIdx}`,
                title: blueprint.permission.title,
                afterAllowText: blueprint.permission.afterAllowText,
                afterDenyText: blueprint.permission.afterDenyText,
              },
            }
          : {}),
        ...(targetState === "error"
          ? {
              errorMessage:
                blueprint.errorMessage ?? `Simulated failure while running ${name} in ${convId}`,
            }
          : {}),
        ...(targetState === "idle" && blueprint.postMainMessage && rng() > 0.35
          ? { postMainMessage: blueprint.postMainMessage }
          : {}),
      };

      scenariosByPrompt[prompt] = scenario;
      workers.push({
        conversationId: convId,
        name,
        model: modelSpec.id,
        thoughtLevel,
        mode,
        prompt,
        targetState,
        steerPrompt:
          targetState === "steering"
            ? (blueprint.steerPrompt ?? "Prioritize minimal diff and skip unrelated cleanup.")
            : undefined,
        scenario,
      });
    }
  }

  return { conversationIds, workers, scenariosByPrompt };
}

function waitForWorkerStatus(
  manager: WorkerManager,
  workerId: string,
  targets: readonly WorkerStatus[],
  timeoutMs = 5_000,
): Promise<WorkerStatus> {
  const current = manager.listWorkers().find((w) => w.worker_id === workerId)?.status;
  if (current && targets.includes(current)) {
    return Promise.resolve(current);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      manager.off("worker_status", onStatus);
      const fallback =
        manager.listWorkers().find((w) => w.worker_id === workerId)?.status ?? "running";
      resolve(fallback);
    }, timeoutMs);
    const onStatus = (id: string, status: WorkerStatus) => {
      if (id === workerId && targets.includes(status)) {
        clearTimeout(timer);
        manager.off("worker_status", onStatus);
        resolve(status);
      }
    };
    manager.on("worker_status", onStatus);
  });
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function stopExistingDaemonIfNeeded(runtimeDir: string, replace: boolean): Promise<void> {
  const existing = readRuntimeInfo(runtimeDir);
  if (!existing) return;

  const probe = await probeDaemonHealth(existing);
  if (!probe.healthy && !isProcessAlive(existing.pid)) {
    return;
  }

  if (!replace) {
    throw new Error(
      [
        `A tether daemon is already running (pid=${existing.pid}, runtimeDir=${runtimeDir}).`,
        "Pass --replace to restart it in demo mode, --attach to spawn into it, or --runtime-dir <dir> for an isolated demo daemon.",
      ].join(" "),
    );
  }

  if (probe.healthy) {
    await daemonHttpRequest(existing, "POST", "/shutdown", {}, 3_000);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (!isProcessAlive(existing.pid) && !readRuntimeInfo(runtimeDir)) {
        return;
      }
      await delay(80);
    }
    throw new Error(
      `Existing daemon (pid=${existing.pid}, runtimeDir=${runtimeDir}) did not stop within 5s after /shutdown.`,
    );
  } else {
    throw new Error(
      `Existing daemon (pid=${existing.pid}) is alive but failed health check (${probe.errorMessage ?? "unhealthy"}). Stop it manually before replacing.`,
    );
  }
}

async function seedDirectly(
  manager: WorkerManager,
  plan: ReturnType<typeof buildDemoPlan>,
): Promise<SeededWorkerInfo[]> {
  const seeded: SeededWorkerInfo[] = [];
  const workersByConv = new Map<string, string[]>();

  for (const w of plan.workers) {
    const spawned = await manager.spawnWorker({
      conversation_id: w.conversationId,
      name: w.name,
      prompt: w.prompt,
      model: w.model,
      thought_level: w.thoughtLevel,
      mode: w.mode,
      cwd: process.cwd(),
    });

    if (w.targetState === "idle") {
      await waitForWorkerStatus(manager, spawned.worker_id, ["idle", "error"]);
    } else if (w.targetState === "needs_permission") {
      await waitForWorkerStatus(manager, spawned.worker_id, ["needs_permission", "idle", "error"]);
    } else if (w.targetState === "error") {
      await waitForWorkerStatus(manager, spawned.worker_id, ["error", "idle"]);
    } else if (w.targetState === "closed") {
      await waitForWorkerStatus(manager, spawned.worker_id, ["idle", "error"]);
      await manager.closeWorker(spawned.worker_id, w.conversationId);
    } else if (w.targetState === "steering") {
      await delay(120);
      await manager.steerWorker(
        spawned.worker_id,
        w.steerPrompt ?? "Adjust scope to focus on critical paths first.",
        { conversationId: w.conversationId },
      );
      await delay(80);
    } else {
      await delay(120);
    }

    const list = workersByConv.get(w.conversationId) ?? [];
    list.push(spawned.worker_id);
    workersByConv.set(w.conversationId, list);

    const summary = manager
      .listWorkers(w.conversationId, { strict: true })
      .find((item) => item.worker_id === spawned.worker_id);

    seeded.push({
      worker_id: spawned.worker_id,
      conversation_id: w.conversationId,
      name: w.name,
      model: w.model,
      thought_level: w.thoughtLevel,
      mode: w.mode,
      target_state: w.targetState,
      status: summary?.status ?? spawned.status,
    });
  }

  // Add a sibling peer message in conversations that have >= 2 workers (non-blocking if busy).
  for (const [convId, ids] of workersByConv.entries()) {
    const firstId = ids[0];
    const secondId = ids[1];
    if (firstId && secondId) {
      await manager.handlePostMessage(
        firstId,
        secondId,
        `Heads up from ${firstId}: shared findings are ready for ${convId}.`,
      );
    }
  }

  return seeded;
}

function getDemoScenariosPath(runtimeDir: string): string {
  return path.join(runtimeDir, "demo-scenarios.json");
}

async function seedViaHttp(
  runtimeDir: string,
  plan: ReturnType<typeof buildDemoPlan>,
): Promise<{ endpoint: string; transport: string; seeded: SeededWorkerInfo[] }> {
  const info = readRuntimeInfo(runtimeDir);
  if (!info || !(await probeDaemonHealth(info)).healthy) {
    throw new Error(
      `No healthy tether daemon found in ${runtimeDir}. Omit --attach to start a demo daemon.`,
    );
  }

  const scenariosFile = getDemoScenariosPath(runtimeDir);
  if (!fs.existsSync(scenariosFile)) {
    throw new Error(
      `Daemon in ${runtimeDir} does not appear to be a demo daemon (missing ${scenariosFile}). Refusing to spawn demo workers into a non-demo daemon.`,
    );
  }
  const existingScenarios = JSON.parse(fs.readFileSync(scenariosFile, "utf8")) as Record<
    string,
    DemoScenario
  >;
  fs.writeFileSync(
    scenariosFile,
    JSON.stringify({ ...existingScenarios, ...plan.scenariosByPrompt }, null, 2),
    { mode: 0o600 },
  );

  const seeded: SeededWorkerInfo[] = [];
  for (const w of plan.workers) {
    const res = await daemonHttpRequest<{
      worker_id: string;
      conversation_id: string;
      status: WorkerStatus;
    }>(info, "POST", "/workers/spawn", {
      conversation_id: w.conversationId,
      name: w.name,
      prompt: w.prompt,
      model: w.model,
      thought_level: w.thoughtLevel,
      mode: w.mode,
      cwd: process.cwd(),
    });
    if (res.status >= 400) {
      throw new Error(`Failed to spawn ${w.name}: HTTP ${res.status} ${JSON.stringify(res.data)}`);
    }

    if (w.targetState === "steering" && w.steerPrompt) {
      await delay(120);
      const steerRes = await daemonHttpRequest(info, "POST", "/workers/steer", {
        worker_id: res.data.worker_id,
        conversation_id: w.conversationId,
        prompt: w.steerPrompt,
      });
      if (steerRes.status >= 400) {
        throw new Error(
          `Failed to steer ${w.name}: HTTP ${steerRes.status} ${JSON.stringify(steerRes.data)}`,
        );
      }
    } else if (w.targetState === "closed") {
      await delay(150);
      const closeRes = await daemonHttpRequest(info, "POST", "/workers/close", {
        worker_id: res.data.worker_id,
        conversation_id: w.conversationId,
      });
      if (closeRes.status >= 400) {
        throw new Error(
          `Failed to close ${w.name}: HTTP ${closeRes.status} ${JSON.stringify(closeRes.data)}`,
        );
      }
    }

    const listRes = await daemonHttpRequest<{ workers: WorkerSummary[] }>(
      info,
      "GET",
      `/workers?conversation_id=${encodeURIComponent(w.conversationId)}`,
    );
    if (listRes.status >= 400) {
      throw new Error(
        `Failed to list workers for ${w.conversationId}: HTTP ${listRes.status} ${JSON.stringify(listRes.data)}`,
      );
    }
    const summary = listRes.data.workers?.find((item) => item.worker_id === res.data.worker_id);

    seeded.push({
      worker_id: res.data.worker_id,
      conversation_id: w.conversationId,
      name: w.name,
      model: w.model,
      thought_level: w.thoughtLevel,
      mode: w.mode,
      target_state: w.targetState,
      status: summary?.status ?? res.data.status,
    });
  }

  const endpoint =
    info.transport === "unix"
      ? (info.socketPath ?? "")
      : `http://${info.host ?? "127.0.0.1"}:${info.port ?? 0}`;

  return { endpoint, transport: info.transport, seeded };
}

function formatSummary(summary: SeedSummary): string {
  const lines: string[] = [
    `Seeded ${summary.conversations.length} demo conversation(s) (seed=${summary.seed})`,
    `Daemon: ${summary.transport} (${summary.endpoint})`,
    `Runtime dir: ${summary.runtime_dir}`,
    "",
  ];

  for (const conv of summary.conversations) {
    lines.push(`Conversation: ${conv.conversation_id}`);
    for (const w of conv.workers) {
      lines.push(
        `  - ${w.name.padEnd(18)} ${w.worker_id}  [${w.status.padEnd(16)}]  ${w.model}/${w.thought_level}  mode=${w.mode}`,
      );
    }
    lines.push("");
  }

  const firstConv = summary.conversations[0]?.conversation_id ?? "";
  const envPrefix =
    summary.runtime_dir !== getRuntimeDir() ? `TETHER_RUNTIME_DIR="${summary.runtime_dir}" ` : "";
  lines.push("Quick commands:");
  lines.push(`  ${envPrefix}./bin/worker-ctl list --all`);
  if (firstConv) {
    lines.push(`  ${envPrefix}./bin/worker-ctl list --conversation-id ${firstConv}`);
  }
  return lines.join("\n");
}

function buildSummaryObject(
  options: SeedCliOptions,
  transport: string,
  endpoint: string,
  conversationIds: string[],
  seeded: SeededWorkerInfo[],
): SeedSummary {
  return {
    seed: options.seed,
    runtime_dir: options.runtimeDir,
    transport,
    endpoint,
    conversations: conversationIds.map((id) => ({
      conversation_id: id,
      workers: seeded.filter((w) => w.conversation_id === id),
    })),
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const plan = buildDemoPlan(options);

  if (options.attach) {
    const { endpoint, transport, seeded } = await seedViaHttp(options.runtimeDir, plan);
    const summary = buildSummaryObject(options, transport, endpoint, plan.conversationIds, seeded);
    if (options.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatSummary(summary)}\n`);
    }
    return;
  }

  await stopExistingDaemonIfNeeded(options.runtimeDir, options.replace);

  const scenariosFile = getDemoScenariosPath(options.runtimeDir);
  let daemon: Awaited<ReturnType<typeof startDaemon>> | null = null;
  let cleanedUp = false;
  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (daemon) {
      for (const w of daemon.manager.listWorkers()) {
        if (w.status !== "closed") {
          await daemon.manager.closeWorker(w.worker_id, w.conversation_id).catch(() => {});
        }
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      await daemon.close();
    }
    try {
      fs.unlinkSync(scenariosFile);
    } catch {
      // Ignore missing temp file.
    }
  };

  try {
    fs.mkdirSync(options.runtimeDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(scenariosFile, JSON.stringify(plan.scenariosByPrompt, null, 2), {
      mode: 0o600,
    });

    daemon = await startDaemon({
      runtimeDir: options.runtimeDir,
      acpCommand: process.execPath,
      acpArgs: [DEMO_ACP_SCRIPT],
      acpEnv: {
        ...process.env,
        TETHER_DEMO_SCENARIOS_FILE: scenariosFile,
      },
      sandbox: false,
      enableLoopbackMcp: true,
    });
    const seeded = await seedDirectly(daemon.manager, plan);
    const endpoint =
      daemon.info.transport === "unix"
        ? (daemon.info.socketPath ?? "")
        : `http://${daemon.info.host ?? "127.0.0.1"}:${daemon.info.port ?? 0}`;

    const summary = buildSummaryObject(
      options,
      daemon.info.transport,
      endpoint,
      plan.conversationIds,
      seeded,
    );

    if (options.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatSummary(summary)}\n`);
      process.stdout.write("\nDemo daemon is running. Press Ctrl+C to stop.\n");
    }

    const onSignal = () => {
      void cleanup().then(() => process.exit(0));
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  } catch (err) {
    await cleanup();
    throw err;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(entry) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(entry) === path.resolve(selfPath);
  }
}

if (isMainModule()) {
  main().catch((err) => {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
