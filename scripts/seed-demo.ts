import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { daemonHttpRequest, probeDaemonHealth } from "../src/daemon-client.ts";
import { startDaemon } from "../src/daemon.ts";
import { isProcessAlive } from "../src/file-lock.ts";
import { getRuntimeDir, readRuntimeInfo } from "../src/runtime.ts";
import type { WorkerMode, WorkerStatus, WorkerSummary } from "../src/types.ts";
import type { WorkerManager } from "../src/worker-manager.ts";
import type { DemoScenario, DemoToolStep } from "./demo-acp-server.ts";
import { CONVERSATION_TOPICS, MODELS, MODES, WORKER_BLUEPRINTS } from "./demo-blueprints.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEMO_ACP_SCRIPT = path.join(__dirname, "demo-acp-server.ts");

type TargetState = "idle" | "running" | "steering" | "needs_permission" | "error" | "closed";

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
  turns: number;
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
      "  --runtime-dir <dir>      Target daemon runtime dir (default: TELRA_RUNTIME_DIR or /tmp/telra-<uid>)",
      "  --replace                Stop any existing daemon in runtime-dir before starting demo daemon",
      "  --attach                 Populate into an already-running daemon without starting a new one",
      "  --json                   Print seeded summary as JSON",
      "  -h, --help               Show this help",
      "",
      "Examples:",
      "  npm run demo:seed -- --replace",
      "  npm run demo:seed -- --conversation-id conv-local-test --workers 4 --seed 42 --replace",
      "  npm run demo:seed -- --runtime-dir /tmp/telra-demo --conversations 4",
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

interface PlannedTurn {
  prompt: string;
  behavior: DemoScenario["behavior"];
}

interface PlannedWorker {
  conversationId: string;
  name: string;
  model: string;
  thoughtLevel: string;
  mode: WorkerMode;
  turns: PlannedTurn[];
  targetState: TargetState;
  steerPrompt?: string;
}

function makeUniquePrompt(
  basePrompt: string,
  convId: string,
  idx: number,
  registry: Record<string, DemoScenario>,
): string {
  if (registry[basePrompt] === undefined) return basePrompt;
  const scope = convId.replace(/^demo-conv-/, "");
  return `${basePrompt} (${scope} #${idx})`;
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

      // Cycle across short, 1-paragraph, and 2-paragraph prompts so every conversation has variety.
      const promptIdx =
        (cIdx + wIdx + Math.floor(rng() * blueprint.prompts.length)) % blueprint.prompts.length;
      const basePrompt = blueprint.prompts[promptIdx] ?? blueprint.prompts[0] ?? "Audit workspace";
      const firstPrompt = makeUniquePrompt(basePrompt, convId, globalIdx++, scenariosByPrompt);

      const finalBehavior: DemoScenario["behavior"] =
        targetState === "steering" ? "running" : targetState === "closed" ? "idle" : targetState;

      // Turn 1 always completes cleanly so every worker has a substantial, scrollable history
      // with file references, inline code, lists, diffs, and tables.
      const firstTools: DemoToolStep[] = blueprint.tools.map((t, tIdx) => ({
        ...t,
        toolCallId: `${t.toolCallId}-${globalIdx}-${tIdx}`,
        finalStatus: "completed",
      }));

      const firstScenario: DemoScenario = {
        behavior: "idle",
        thought: blueprint.thought,
        tools: firstTools,
        chunks: [...blueprint.chunks],
        ...(targetState === "idle" && blueprint.postMainMessage && rng() > 0.35
          ? { postMainMessage: blueprint.postMainMessage }
          : {}),
      };
      scenariosByPrompt[firstPrompt] = firstScenario;

      const turns: PlannedTurn[] = [{ prompt: firstPrompt, behavior: "idle" }];

      // Add completed follow-up turns for idle/closed workers (1-2 extra turns),
      // or a single active final turn for running/steering/needs_permission/error workers.
      if (finalBehavior === "idle") {
        for (const ft of blueprint.followUpTurns) {
          const fp = makeUniquePrompt(ft.prompt, convId, globalIdx++, scenariosByPrompt);
          const ftTools: DemoToolStep[] = ft.tools.map((t, tIdx) => ({
            ...t,
            toolCallId: `${t.toolCallId}-${globalIdx}-${tIdx}`,
            finalStatus: "completed",
          }));
          scenariosByPrompt[fp] = {
            behavior: "idle",
            thought: ft.thought,
            tools: ftTools,
            chunks: [...ft.chunks],
          };
          turns.push({ prompt: fp, behavior: "idle" });
        }
      } else {
        // Optionally include 1 completed middle turn before the active final turn.
        const firstFollowUp = blueprint.followUpTurns[0];
        if (firstFollowUp && rng() > 0.4) {
          const midPrompt = makeUniquePrompt(
            firstFollowUp.prompt,
            convId,
            globalIdx++,
            scenariosByPrompt,
          );
          scenariosByPrompt[midPrompt] = {
            behavior: "idle",
            thought: firstFollowUp.thought,
            tools: firstFollowUp.tools.map((t, tIdx) => ({
              ...t,
              toolCallId: `${t.toolCallId}-${globalIdx}-${tIdx}`,
              finalStatus: "completed",
            })),
            chunks: [...firstFollowUp.chunks],
          };
          turns.push({ prompt: midPrompt, behavior: "idle" });
        }

        const activeBase =
          blueprint.activeFollowUpPrompt ??
          `Run the follow-up verification step for ${name} and report any remaining issues.`;
        const activePrompt = makeUniquePrompt(activeBase, convId, globalIdx++, scenariosByPrompt);
        const activeToolId = `tc-active-${globalIdx}`;
        const activeScenario: DemoScenario = {
          behavior: finalBehavior,
          thought: `Executing follow-up verification for ${name} in ${convId}.`,
          tools: [
            {
              toolCallId: activeToolId,
              title: `verify ${name}`,
              kind: "execute",
              rawInput: { worker: name, scope: convId },
              rawOutput: finalBehavior === "error" ? { exitCode: 1 } : { started: true },
              finalStatus: finalBehavior === "error" ? "failed" : "completed",
            },
          ],
          chunks:
            finalBehavior === "running"
              ? [`Running follow-up verification pass for \`${name}\`...\n`]
              : [],
          ...(blueprint.streamChunks ? { streamChunks: [...blueprint.streamChunks] } : {}),
          ...(finalBehavior === "needs_permission" && blueprint.permission
            ? {
                permission: {
                  toolCallId: `perm-${globalIdx}`,
                  title: blueprint.permission.title,
                  afterAllowText: blueprint.permission.afterAllowText,
                  afterDenyText: blueprint.permission.afterDenyText,
                },
              }
            : {}),
          ...(finalBehavior === "error"
            ? {
                errorMessage:
                  blueprint.errorMessage ?? `Simulated failure while running ${name} in ${convId}`,
              }
            : {}),
        };
        scenariosByPrompt[activePrompt] = activeScenario;
        turns.push({ prompt: activePrompt, behavior: finalBehavior });
      }

      workers.push({
        conversationId: convId,
        name,
        model: modelSpec.id,
        thoughtLevel,
        mode,
        turns,
        targetState,
        steerPrompt:
          targetState === "steering"
            ? (blueprint.steerPrompt ?? "Prioritize minimal diff and skip unrelated cleanup.")
            : undefined,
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
        `A telra daemon is already running (pid=${existing.pid}, runtimeDir=${runtimeDir}).`,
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
    const firstTurn = w.turns[0];
    if (!firstTurn) continue;

    const spawned = await manager.spawnWorker({
      conversation_id: w.conversationId,
      name: w.name,
      prompt: firstTurn.prompt,
      model: w.model,
      thought_level: w.thoughtLevel,
      mode: w.mode,
      cwd: process.cwd(),
    });
    await waitForWorkerStatus(manager, spawned.worker_id, ["idle", "error"]);

    for (let tIdx = 1; tIdx < w.turns.length; tIdx++) {
      const turn = w.turns[tIdx];
      if (!turn) continue;
      await manager.followUpWorker(spawned.worker_id, turn.prompt, false, w.conversationId);
      if (turn.behavior === "idle") {
        await waitForWorkerStatus(manager, spawned.worker_id, ["idle", "error"]);
      } else if (turn.behavior === "needs_permission") {
        await waitForWorkerStatus(manager, spawned.worker_id, [
          "needs_permission",
          "idle",
          "error",
        ]);
      } else if (turn.behavior === "error") {
        await waitForWorkerStatus(manager, spawned.worker_id, ["error", "idle"]);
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
    }

    if (w.targetState === "closed") {
      await manager.closeWorker(spawned.worker_id, w.conversationId);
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
      turns: w.turns.length,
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

async function waitForHttpWorkerStatus(
  info: NonNullable<ReturnType<typeof readRuntimeInfo>>,
  conversationId: string,
  workerId: string,
  targets: readonly WorkerStatus[],
  timeoutMs = 5_000,
): Promise<WorkerStatus> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus: WorkerStatus = "running";
  while (Date.now() < deadline) {
    const listRes = await daemonHttpRequest<{ workers: WorkerSummary[] }>(
      info,
      "GET",
      `/workers?conversation_id=${encodeURIComponent(conversationId)}`,
    );
    const match = listRes.data.workers?.find((item) => item.worker_id === workerId);
    if (match) {
      lastStatus = match.status;
      if (targets.includes(match.status)) return match.status;
    }
    await delay(60);
  }
  return lastStatus;
}

async function seedViaHttp(
  runtimeDir: string,
  plan: ReturnType<typeof buildDemoPlan>,
): Promise<{ endpoint: string; transport: string; seeded: SeededWorkerInfo[] }> {
  const info = readRuntimeInfo(runtimeDir);
  if (!info || !(await probeDaemonHealth(info)).healthy) {
    throw new Error(
      `No healthy telra daemon found in ${runtimeDir}. Omit --attach to start a demo daemon.`,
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
    const firstTurn = w.turns[0];
    if (!firstTurn) continue;

    const res = await daemonHttpRequest<{
      worker_id: string;
      conversation_id: string;
      status: WorkerStatus;
    }>(info, "POST", "/workers/spawn", {
      conversation_id: w.conversationId,
      name: w.name,
      prompt: firstTurn.prompt,
      model: w.model,
      thought_level: w.thoughtLevel,
      mode: w.mode,
      cwd: process.cwd(),
    });
    if (res.status >= 400) {
      throw new Error(`Failed to spawn ${w.name}: HTTP ${res.status} ${JSON.stringify(res.data)}`);
    }

    await waitForHttpWorkerStatus(info, w.conversationId, res.data.worker_id, ["idle", "error"]);

    for (let tIdx = 1; tIdx < w.turns.length; tIdx++) {
      const turn = w.turns[tIdx];
      if (!turn) continue;
      const followRes = await daemonHttpRequest(info, "POST", "/workers/follow-up", {
        worker_id: res.data.worker_id,
        conversation_id: w.conversationId,
        prompt: turn.prompt,
        interrupt: false,
      });
      if (followRes.status >= 400) {
        throw new Error(
          `Failed to follow up ${w.name}: HTTP ${followRes.status} ${JSON.stringify(followRes.data)}`,
        );
      }

      if (turn.behavior === "idle") {
        await waitForHttpWorkerStatus(info, w.conversationId, res.data.worker_id, [
          "idle",
          "error",
        ]);
      } else if (turn.behavior === "needs_permission") {
        await waitForHttpWorkerStatus(info, w.conversationId, res.data.worker_id, [
          "needs_permission",
          "idle",
          "error",
        ]);
      } else if (turn.behavior === "error") {
        await waitForHttpWorkerStatus(info, w.conversationId, res.data.worker_id, [
          "error",
          "idle",
        ]);
      } else if (w.targetState === "steering" && w.steerPrompt) {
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
      } else {
        await delay(120);
      }
    }

    if (w.targetState === "closed") {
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
      turns: w.turns.length,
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
        `  - ${w.name.padEnd(18)} ${w.worker_id}  [${w.status.padEnd(16)}]  ${w.turns}t  ${w.model}/${w.thought_level}  mode=${w.mode}`,
      );
    }
    lines.push("");
  }

  const firstConv = summary.conversations[0]?.conversation_id ?? "";
  const envPrefix =
    summary.runtime_dir !== getRuntimeDir() ? `TELRA_RUNTIME_DIR="${summary.runtime_dir}" ` : "";
  lines.push("Quick commands:");
  lines.push(`  ${envPrefix}./bin/telra-ctl list --all`);
  if (firstConv) {
    lines.push(`  ${envPrefix}./bin/telra-ctl list --conversation-id ${firstConv}`);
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
        TELRA_DEMO_SCENARIOS_FILE: scenariosFile,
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
