import type http from "node:http";
import { AcpTimeoutError } from "./acp-client.ts";
import { readRequestBody } from "./request-body.ts";
import { type SpawnWorkerInput, WorkerError } from "./types.ts";
import type { WorkerManager } from "./worker-manager.ts";

/** What the endpoints act on. */
export interface ServedDaemon {
  manager: WorkerManager;
}

export interface RouteRequest {
  req: http.IncomingMessage;
  res: http.ServerResponse;
}

/** Returns the body of a 200 reply, or undefined when no client is left to answer. */
export type Route = (request: RouteRequest, daemon: ServedDaemon) => unknown;

export async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const text = (await readRequestBody(req)).trim();
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch (err) {
    throw new WorkerError("INVALID_JSON", `Invalid JSON body: ${err}`, undefined, 400);
  }
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

/** Answers with the status and error body for `err`, unless the reply is already gone. */
export function sendError(res: http.ServerResponse, err: unknown): void {
  if (res.headersSent || res.destroyed || res.writableEnded) {
    return;
  }
  if (err instanceof WorkerError) {
    sendJson(res, err.statusCode, err.toJSON());
    return;
  }
  if (err instanceof AcpTimeoutError) {
    sendJson(res, 504, { error: { code: err.code, message: err.message } });
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  sendJson(res, 500, { error: { code: "INTERNAL_ERROR", message } });
}

function invalidInput(message: string): WorkerError {
  return new WorkerError("INVALID_INPUT", message, undefined, 400);
}

/** Any present value as text, and an absent one as empty. */
function stringOrEmpty(value: unknown): string {
  return String(value ?? "");
}

/** Only a string counts; any other value is treated as absent. */
function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

async function spawnWorker({ req, res }: RouteRequest, { manager }: ServedDaemon) {
  const body = await readJsonBody(req);
  if (typeof body.prompt !== "string" || !body.prompt.trim()) {
    throw invalidInput("prompt is required");
  }
  if (res.destroyed || res.writableEnded) {
    return undefined;
  }
  const abortController = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      abortController.abort(new Error("Client disconnected before spawn completed"));
    }
  };
  res.on("close", onClose);
  try {
    const result = await manager.spawnWorker(body as unknown as SpawnWorkerInput, {
      signal: abortController.signal,
    });
    if (res.destroyed || res.writableEnded) {
      if (!res.writableEnded) {
        try {
          await manager.closeWorker(result.worker_id, result.conversation_id);
        } catch (closeErr) {
          if (!(closeErr instanceof WorkerError && closeErr.code === "WORKER_NOT_FOUND")) {
            throw closeErr;
          }
        }
      }
      return undefined;
    }
    return result;
  } finally {
    res.off("close", onClose);
  }
}

async function steerWorker({ req }: RouteRequest, { manager }: ServedDaemon) {
  const body = await readJsonBody(req);
  const workerId = stringOrEmpty(body.worker_id);
  const prompt = stringOrEmpty(body.prompt);
  const denyPendingAndSteer = Boolean(body.deny_pending_and_steer ?? body.denyPendingAndSteer);
  const conversationId = optionalString(body.conversation_id);
  if (!workerId || !prompt) {
    throw invalidInput("worker_id and prompt are required");
  }
  return manager.steerWorker(workerId, prompt, { denyPendingAndSteer, conversationId });
}

async function interruptWorker({ req }: RouteRequest, { manager }: ServedDaemon) {
  const body = await readJsonBody(req);
  const workerId = stringOrEmpty(body.worker_id);
  const prompt = optionalString(body.prompt);
  const conversationId = optionalString(body.conversation_id);
  if (!workerId) {
    throw invalidInput("worker_id is required");
  }
  return manager.interruptWorker(workerId, prompt, conversationId);
}

const ROUTES: ReadonlyMap<string, Route> = new Map<string, Route>([
  ["POST /workers/spawn", spawnWorker],
  ["POST /workers/steer", steerWorker],
  ["POST /workers/interrupt", interruptWorker],
]);

export function findRoute(method: string | undefined, pathname: string): Route | undefined {
  return ROUTES.get(`${method} ${pathname}`);
}
