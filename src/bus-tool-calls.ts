// What the telra_bus tools do once a worker calls them.

import { boundWorkerResultPayload } from "./event-limits.ts";
import {
  MAX_TOOL_RESULT_BYTES,
  WorkerError,
  type CloseWorkerResult,
  type CompactWorkerSummary,
  type FollowUpWorkerResult,
  type PostMessageResult,
  type SpawnWorkerInput,
  type SpawnWorkerResult,
  type WorkerResultPayload,
} from "./types.ts";

export type BusSpawnWorkerInput = Omit<SpawnWorkerInput, "conversation_id" | "parent_worker_id">;

export interface LoopbackMcpHandlers {
  postMessage: (
    senderWorkerId: string,
    recipient: string,
    body: string,
  ) => Promise<PostMessageResult> | PostMessageResult;
  spawnWorker: (
    callerWorkerId: string,
    input: BusSpawnWorkerInput,
    options?: { signal?: AbortSignal },
  ) => Promise<SpawnWorkerResult> | SpawnWorkerResult;
  followUpWorker: (
    callerWorkerId: string,
    workerId: string,
    prompt: string,
    interrupt?: boolean,
  ) => Promise<FollowUpWorkerResult> | FollowUpWorkerResult;
  getWorkerResult: (
    callerWorkerId: string,
    workerId: string,
    tailLines?: number,
    allTurns?: boolean,
  ) => Promise<WorkerResultPayload> | WorkerResultPayload;
  listWorkers: (
    callerWorkerId: string,
  ) =>
    | Promise<{ conversation_id: string | null; workers: CompactWorkerSummary[] }>
    | { conversation_id: string | null; workers: CompactWorkerSummary[] };
  closeWorker: (
    callerWorkerId: string,
    workerId: string,
  ) => Promise<CloseWorkerResult> | CloseWorkerResult;
}

export interface BusToolResult {
  isError?: true;
  content: { type: "text"; text: string }[];
  structuredContent: object;
}

/** Who is calling a tool, and what the call ends up in. */
export interface BusCall {
  handlers: LoopbackMcpHandlers;
  callerWorkerId: string;
}

function toolResult(structuredContent: object, text: unknown = structuredContent): BusToolResult {
  return { content: [{ type: "text", text: JSON.stringify(text) }], structuredContent };
}

export function errorResult(payload: object): BusToolResult {
  return { isError: true, ...toolResult(payload) };
}

function requireNonBlank(args: Record<string, unknown>, argument: string): string {
  const value = args[argument] as string;
  if (!value.trim()) {
    const message = `Invalid argument "${argument}": must not be blank`;
    throw new WorkerError("INVALID_INPUT", message, undefined, 400);
  }
  return value;
}

export async function postMessage(
  { handlers, callerWorkerId }: BusCall,
  args: Record<string, unknown>,
): Promise<BusToolResult> {
  const recipient = requireNonBlank(args, "recipient").trim();
  const outcome = await handlers.postMessage(callerWorkerId, recipient, args.body as string);
  return outcome.ok ? toolResult(outcome) : errorResult(outcome);
}

export async function followUpWorker(
  { handlers, callerWorkerId }: BusCall,
  args: Record<string, unknown>,
): Promise<BusToolResult> {
  const workerId = requireNonBlank(args, "worker_id").trim();
  const prompt = requireNonBlank(args, "prompt");
  const interrupt = (args.interrupt as boolean | undefined) ?? false;
  return toolResult(await handlers.followUpWorker(callerWorkerId, workerId, prompt, interrupt));
}

export async function getWorkerResult(
  { handlers, callerWorkerId }: BusCall,
  args: Record<string, unknown>,
): Promise<BusToolResult> {
  const workerId = requireNonBlank(args, "worker_id").trim();
  const tailLines = args.tail_lines as number | undefined;
  const allTurns = (args.all_turns as boolean | undefined) ?? false;
  const outcome = await handlers.getWorkerResult(callerWorkerId, workerId, tailLines, allTurns);
  return toolResult(
    boundWorkerResultPayload(outcome, MAX_TOOL_RESULT_BYTES, {
      keepTail: typeof tailLines === "number",
    }),
  );
}

export async function listWorkers({ handlers, callerWorkerId }: BusCall): Promise<BusToolResult> {
  const outcome = await handlers.listWorkers(callerWorkerId);
  return toolResult(outcome, outcome.workers);
}

export async function closeWorker(
  { handlers, callerWorkerId }: BusCall,
  args: Record<string, unknown>,
): Promise<BusToolResult> {
  const workerId = requireNonBlank(args, "worker_id").trim();
  return toolResult(await handlers.closeWorker(callerWorkerId, workerId));
}
