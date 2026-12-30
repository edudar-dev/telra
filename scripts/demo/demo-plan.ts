import type { WorkerMode } from "../../src/types.ts";
import type { DemoScenario, DemoToolStep } from "./demo-acp-server.ts";
import type { SeedCliOptions } from "./demo-args.ts";
import { CONVERSATION_TOPICS, MODELS, MODES, WORKER_BLUEPRINTS } from "./demo-blueprints.ts";

export type TargetState = "idle" | "running" | "steering" | "needs_permission" | "error" | "closed";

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

interface PlannedTurn {
  prompt: string;
  behavior: DemoScenario["behavior"];
}

export interface PlannedWorker {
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

export function buildDemoPlan(options: SeedCliOptions): {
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
