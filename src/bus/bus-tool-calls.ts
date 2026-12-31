// What the telra_bus tools do once a worker calls them.

import { AcpTimeoutError } from "../acp/acp-messages.ts";
import { boundWorkerResultPayload } from "../workers/event-limits.ts";
import { type ToolDefinition, validateToolArguments } from "../mcp/mcp-schema.ts";
import {
  MAX_TOOL_RESULT_BYTES,
  WorkerError,
  type BusWaitInput,
  type BusWaitResult,
  type CloseWorkerResult,
  type CompactWorkerSummary,
  type FollowUpWorkerResult,
  type PostMessageResult,
  type SpawnWorkerInput,
  type SpawnWorkerResult,
  type WorkerResultPayload,
} from "../types.ts";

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
  waitForWorkers: (
    callerWorkerId: string,
    input: BusWaitInput,
    options?: { signal?: AbortSignal },
  ) => Promise<BusWaitResult> | BusWaitResult;
  closeWorker: (
    callerWorkerId: string,
    workerId: string,
  ) => Promise<CloseWorkerResult> | CloseWorkerResult;
}

export interface BusToolResult {
  isError?: true;
  content: { type: "text"; text: string }[];
  /** Absent from a failure, whose body would not match the tool's output schema. */
  structuredContent?: object;
}

/** The connection a call arrived on, as far as a tool depends on it. */
export interface BusConnection {
  /** True once no answer can reach the caller. */
  isClosed: () => boolean;
  /** Calls `listener` if the caller disconnects unanswered; returns how to stop listening. */
  onDisconnect: (listener: () => void) => () => void;
}

/** Who is calling a tool, and what the call ends up in. */
export interface BusCall {
  handlers: LoopbackMcpHandlers;
  callerWorkerId: string;
  connection: BusConnection;
}

function toolResult(structuredContent: object, text: unknown = structuredContent): BusToolResult {
  return { content: [{ type: "text", text: JSON.stringify(text) }], structuredContent };
}

function errorResult(payload: object): BusToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function structuredError(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): BusToolResult {
  return errorResult({ error: { code, message, ...(details ? { details } : {}) } });
}

function failureResult(err: unknown): BusToolResult {
  if (err instanceof WorkerError) return errorResult(err.toJSON());
  if (err instanceof AcpTimeoutError) return structuredError(err.code, err.message);
  const message = err instanceof Error ? err.message : String(err);
  return structuredError("INTERNAL_ERROR", message);
}

function requireNonBlank(args: Record<string, unknown>, argument: string): string {
  const value = args[argument] as string;
  if (!value.trim()) {
    const message = `Invalid argument "${argument}": must not be blank`;
    throw new WorkerError("INVALID_INPUT", message, undefined, 400);
  }
  return value;
}

async function postMessage(
  { handlers, callerWorkerId }: BusCall,
  args: Record<string, unknown>,
): Promise<BusToolResult> {
  const recipient = requireNonBlank(args, "recipient").trim();
  const outcome = await handlers.postMessage(callerWorkerId, recipient, args.body as string);
  // A refusal has the shape of the tool's result, so it stays structured.
  return outcome.ok ? toolResult(outcome) : { isError: true, ...toolResult(outcome) };
}

/** Closes a worker that no caller is left to hear about. */
async function closeUnheardWorker(
  { handlers, callerWorkerId }: BusCall,
  workerId: string,
): Promise<void> {
  try {
    await handlers.closeWorker(callerWorkerId, workerId);
  } catch (err) {
    if (!(err instanceof WorkerError && err.code === "WORKER_NOT_FOUND")) throw err;
  }
}

/** Resolves to undefined when the caller has disconnected. */
async function spawnWorker(
  call: BusCall,
  args: Record<string, unknown>,
): Promise<BusToolResult | undefined> {
  const { handlers, callerWorkerId, connection } = call;
  const prompt = requireNonBlank(args, "prompt");
  if (connection.isClosed()) return undefined;
  const input: BusSpawnWorkerInput = {
    prompt,
    ...(args.agent !== undefined ? { agent: args.agent as string } : {}),
    ...(args.name !== undefined ? { name: args.name as string } : {}),
    ...(args.cwd !== undefined ? { cwd: args.cwd as string } : {}),
    ...(args.model !== undefined ? { model: args.model as string } : {}),
    ...(args.thought_level !== undefined ? { thought_level: args.thought_level as string } : {}),
    ...(args.mode !== undefined ? { mode: args.mode as string } : {}),
  };
  const abortController = new AbortController();
  const stopListening = connection.onDisconnect(() => {
    abortController.abort(new Error("Client disconnected before spawn completed"));
  });
  try {
    const outcome = await handlers.spawnWorker(callerWorkerId, input, {
      signal: abortController.signal,
    });
    if (connection.isClosed()) {
      await closeUnheardWorker(call, outcome.worker_id);
      return undefined;
    }
    return toolResult(outcome);
  } finally {
    stopListening();
  }
}

async function followUpWorker(
  { handlers, callerWorkerId }: BusCall,
  args: Record<string, unknown>,
): Promise<BusToolResult> {
  const workerId = requireNonBlank(args, "worker_id").trim();
  const prompt = requireNonBlank(args, "prompt");
  const interrupt = (args.interrupt as boolean | undefined) ?? false;
  return toolResult(await handlers.followUpWorker(callerWorkerId, workerId, prompt, interrupt));
}

async function getWorkerResult(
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

async function listWorkers({ handlers, callerWorkerId }: BusCall): Promise<BusToolResult> {
  const outcome = await handlers.listWorkers(callerWorkerId);
  return toolResult(outcome, outcome.workers);
}

/** Resolves to undefined when the caller has disconnected. */
async function waitForWorkers(
  { handlers, callerWorkerId, connection }: BusCall,
  args: Record<string, unknown>,
): Promise<BusToolResult | undefined> {
  if (connection.isClosed()) return undefined;
  const abandoned = new AbortController();
  const stopListening = connection.onDisconnect(() => abandoned.abort());
  try {
    const outcome = await handlers.waitForWorkers(callerWorkerId, args as BusWaitInput, {
      signal: abandoned.signal,
    });
    return connection.isClosed() ? undefined : toolResult(outcome);
  } finally {
    stopListening();
  }
}

async function closeWorker(
  { handlers, callerWorkerId }: BusCall,
  args: Record<string, unknown>,
): Promise<BusToolResult> {
  const workerId = requireNonBlank(args, "worker_id").trim();
  return toolResult(await handlers.closeWorker(callerWorkerId, workerId));
}

function runTool(
  name: string,
  call: BusCall,
  args: Record<string, unknown>,
): Promise<BusToolResult | undefined> {
  switch (name) {
    case "post_message":
      return postMessage(call, args);
    case "spawn_worker":
      return spawnWorker(call, args);
    case "follow_up_worker":
      return followUpWorker(call, args);
    case "get_worker_result":
      return getWorkerResult(call, args);
    case "list_workers":
      return listWorkers(call);
    case "wait_for_workers":
      return waitForWorkers(call, args);
    case "close_worker":
      return closeWorker(call, args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/**
 * Runs `tool` for a worker; a failure becomes an error result. Resolves to undefined
 * when the caller has disconnected and there is nothing to answer.
 */
export async function callBusTool(
  tool: ToolDefinition,
  rawArgs: unknown,
  call: BusCall,
): Promise<BusToolResult | undefined> {
  const validation = validateToolArguments(tool.inputSchema, rawArgs);
  if (!validation.ok) {
    return structuredError("INVALID_INPUT", validation.message, validation.details);
  }
  try {
    return await runTool(tool.name, call, validation.args);
  } catch (err) {
    return failureResult(err);
  }
}
