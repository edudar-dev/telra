import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { daemonHttpRequest, probeDaemonHealth } from "../../src/daemon/daemon-client.ts";
import { startDaemon } from "../../src/daemon.ts";
import { isProcessAlive } from "../../src/daemon/file-lock.ts";
import { getRuntimeDir, readRuntimeInfo } from "../../src/daemon/runtime.ts";
import type { WorkerMode, WorkerStatus } from "../../src/types.ts";
import { isMorePermissive } from "../../src/workers/worker-limits.ts";
import type { WorkerManager } from "../../src/workers/worker-manager.ts";
import type { DemoScenario } from "./demo-acp-server.ts";
import { parseArgs, type SeedCliOptions } from "./demo-args.ts";
import { buildDemoPlan, type TargetState } from "./demo-plan.ts";
import { delay, directTarget, httpTarget, type SeedTarget } from "./demo-targets.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEMO_ACP_SCRIPT = path.join(__dirname, "demo-acp-server.ts");

export type { SeedCliOptions };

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

/** Runs each planned worker's turns against the target, in plan order. */
async function seedWorkers(
  target: SeedTarget,
  plan: ReturnType<typeof buildDemoPlan>,
): Promise<SeededWorkerInfo[]> {
  const seeded: SeededWorkerInfo[] = [];

  for (const w of plan.workers) {
    const firstTurn = w.turns[0];
    if (!firstTurn) continue;

    const spawned = await target.spawn(w, firstTurn.prompt);
    await target.waitForStatus(w, spawned.worker_id, ["idle", "error"]);

    for (let tIdx = 1; tIdx < w.turns.length; tIdx++) {
      const turn = w.turns[tIdx];
      if (!turn) continue;
      await target.followUp(w, spawned.worker_id, turn.prompt);
      if (turn.behavior === "idle") {
        await target.waitForStatus(w, spawned.worker_id, ["idle", "error"]);
      } else if (turn.behavior === "needs_permission") {
        await target.waitForStatus(w, spawned.worker_id, ["needs_permission", "idle", "error"]);
      } else if (turn.behavior === "error") {
        await target.waitForStatus(w, spawned.worker_id, ["error", "idle"]);
      } else {
        await delay(120);
        if (w.targetState === "steering") {
          await target.steer(w, spawned.worker_id);
        }
      }
    }

    if (w.targetState === "closed") {
      await target.close(w, spawned.worker_id);
    }

    const summary = (await target.listWorkers(w.conversationId)).find(
      (item) => item.worker_id === spawned.worker_id,
    );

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

  return seeded;
}

type Sibling = Pick<SeededWorkerInfo, "worker_id" | "conversation_id" | "mode">;

/** Posts one message between the first two workers of each conversation; returns the refusals. */
export async function postSiblingMessages(
  manager: WorkerManager,
  seeded: readonly Sibling[],
): Promise<string[]> {
  const refusals: string[] = [];
  const byConversation = new Map<string, Sibling[]>();
  for (const w of seeded) {
    byConversation.set(w.conversation_id, [...(byConversation.get(w.conversation_id) ?? []), w]);
  }
  for (const [convId, [first, second]] of byConversation) {
    if (!first || !second) continue;
    // A worker may not message a more permissive one, so the more permissive sibling sends.
    const [sender, recipient] = isMorePermissive(second.mode, first.mode)
      ? [second, first]
      : [first, second];
    const result = await manager.handlePostMessage(
      sender.worker_id,
      recipient.worker_id,
      `Heads up from ${sender.worker_id}: shared findings are ready for ${convId}.`,
    );
    if (!result.ok) {
      refusals.push(
        `No peer message in ${convId}: ${sender.worker_id} to ${recipient.worker_id} was refused (${result.delivered}).`,
      );
    }
  }
  return refusals;
}

async function seedDirectly(
  manager: WorkerManager,
  plan: ReturnType<typeof buildDemoPlan>,
): Promise<SeededWorkerInfo[]> {
  const seeded = await seedWorkers(directTarget(manager), plan);
  for (const refusal of await postSiblingMessages(manager, seeded)) {
    process.stderr.write(`Warning: ${refusal}\n`);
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

  const seeded = await seedWorkers(httpTarget(info), plan);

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
  let starting: ReturnType<typeof startDaemon> | undefined;
  // Demo workers must not mix with the developer's saved ones, which cleanup would close.
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-demo-state-"));
  const releaseDemo = async () => {
    // A failed start has released what it took, and its error is for the seeding to report.
    const daemon = await starting?.catch(() => null);
    if (daemon) {
      for (const w of daemon.manager.listWorkers()) {
        if (w.status !== "closed") {
          await daemon.manager.closeWorker(w.worker_id, w.conversation_id).catch(() => {});
        }
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      await daemon.close();
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
    try {
      fs.unlinkSync(scenariosFile);
    } catch {
      // Ignore missing temp file.
    }
  };
  // Every caller awaits the one run, so a repeated signal cannot exit ahead of it.
  let released: Promise<void> | undefined;
  const cleanup = () => {
    released ??= releaseDemo();
    return released;
  };

  // Installed before the daemon starts: a signal while seeding has as much to clean up.
  const onSignal = () => {
    void cleanup().then(() => process.exit(0));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    fs.mkdirSync(options.runtimeDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(scenariosFile, JSON.stringify(plan.scenariosByPrompt, null, 2), {
      mode: 0o600,
    });

    starting = startDaemon({
      runtimeDir: options.runtimeDir,
      stateDir,
      acpCommand: process.execPath,
      acpArgs: [DEMO_ACP_SCRIPT],
      acpEnv: {
        ...process.env,
        TELRA_DEMO_SCENARIOS_FILE: scenariosFile,
      },
      sandbox: false,
      enableLoopbackMcp: true,
    });
    const daemon = await starting;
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

    // A signal has begun the cleanup, so there is no running demo to announce.
    if (released !== undefined) return;

    if (options.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatSummary(summary)}\n`);
      process.stdout.write("\nDemo daemon is running. Press Ctrl+C to stop.\n");
    }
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
