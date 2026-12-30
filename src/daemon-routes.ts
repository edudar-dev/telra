import type http from "node:http";
import { AcpTimeoutError } from "./acp-client.ts";
import { type ConversationArchiveWatcher, normalizeLoopbackLsUrl } from "./archive-watcher.ts";
import { readRequestBody } from "./request-body.ts";
import { type SpawnWorkerInput, type WorkerConfigInput, WorkerError } from "./types.ts";
import { VERSION } from "./version.ts";
import type { WorkerManager } from "./worker-manager.ts";

/** Lets the reply to `/shutdown` leave before the daemon stops listening. */
const SHUTDOWN_DELAY_MS = 50;

/** What the endpoints act on. */
export interface ServedDaemon {
  manager: WorkerManager;
  archiveWatcher: ConversationArchiveWatcher;
  startedAt: string;
  processPerSession: boolean;
  shutdown: () => void;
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

/** A string without surrounding space; empty for any other value. */
function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function health(
  _: RouteRequest,
  { manager, archiveWatcher, startedAt, processPerSession }: ServedDaemon,
) {
  return {
    ok: true,
    pid: process.pid,
    version: VERSION,
    started_at: startedAt,
    process_per_session: processPerSession,
    loopback_mcp_url: manager.loopbackMcpUrl,
    acp_pid: manager.acpPid,
    archive_watcher: archiveWatcher.getStatus(),
  };
}

async function configureArchiveWatcher(
  { req }: RouteRequest,
  { manager, archiveWatcher }: ServedDaemon,
) {
  const body = await readJsonBody(req);
  const lsAddress = trimmedString(body.ls_address);
  const csrfToken = trimmedString(body.csrf_token);
  if (!lsAddress || !csrfToken) {
    throw invalidInput("ls_address and csrf_token are required");
  }
  if (!normalizeLoopbackLsUrl(lsAddress)) {
    throw invalidInput("ls_address must be a loopback http(s) origin");
  }
  const updated = archiveWatcher.updateConnection(lsAddress, csrfToken);
  if (updated && archiveWatcher.isEnabled() && manager.listTrackedConversationIds().length > 0) {
    void archiveWatcher.checkOnce();
  }
  return { ok: true, updated, archive_watcher: archiveWatcher.getStatus() };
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

async function followUpWorker({ req }: RouteRequest, { manager }: ServedDaemon) {
  const body = await readJsonBody(req);
  const workerId = stringOrEmpty(body.worker_id);
  const prompt = stringOrEmpty(body.prompt);
  const interrupt = Boolean(body.interrupt);
  const conversationId = optionalString(body.conversation_id);
  if (!workerId || !prompt) {
    throw invalidInput("worker_id and prompt are required");
  }
  return manager.followUpWorker(workerId, prompt, interrupt, conversationId);
}

async function resolvePermission({ req }: RouteRequest, { manager }: ServedDaemon) {
  const body = await readJsonBody(req);
  const workerId = stringOrEmpty(body.worker_id);
  const requestId = body.request_id as string | number;
  const decision = String(body.decision ?? "deny");
  const conversationId = optionalString(body.conversation_id);
  if (!workerId || requestId === undefined || requestId === null) {
    throw invalidInput("worker_id and request_id are required");
  }
  return manager.resolvePermission(workerId, requestId, decision, conversationId);
}

async function configureWorker({ req }: RouteRequest, { manager }: ServedDaemon) {
  const body = await readJsonBody(req);
  const workerId = stringOrEmpty(body.worker_id);
  const conversationId = optionalString(body.conversation_id);
  if (!workerId) {
    throw invalidInput("worker_id is required");
  }
  const config: WorkerConfigInput = {
    model: optionalString(body.model),
    thought_level: optionalString(body.thought_level),
    mode: body.mode as string | undefined,
  };
  return manager.setWorkerConfig(workerId, config, conversationId);
}

async function closeWorker({ req }: RouteRequest, { manager }: ServedDaemon) {
  const body = await readJsonBody(req);
  const workerId = stringOrEmpty(body.worker_id);
  const conversationId = optionalString(body.conversation_id);
  if (!workerId) {
    throw invalidInput("worker_id is required");
  }
  return manager.closeWorker(workerId, conversationId);
}

async function closeConversation({ req }: RouteRequest, { manager }: ServedDaemon) {
  const body = await readJsonBody(req);
  const conversationId = trimmedString(body.conversation_id);
  if (!conversationId) {
    throw invalidInput("conversation_id is required");
  }
  return manager.closeConversation(conversationId);
}

function shutdown(_: RouteRequest, daemon: ServedDaemon) {
  setTimeout(() => daemon.shutdown(), SHUTDOWN_DELAY_MS);
  return { ok: true };
}

const ROUTES: ReadonlyMap<string, Route> = new Map<string, Route>([
  ["GET /health", health],
  ["POST /archive-watcher/config", configureArchiveWatcher],
  ["POST /workers/spawn", spawnWorker],
  ["POST /workers/steer", steerWorker],
  ["POST /workers/interrupt", interruptWorker],
  ["POST /workers/follow-up", followUpWorker],
  ["POST /workers/permission", resolvePermission],
  ["POST /workers/config", configureWorker],
  ["POST /workers/close", closeWorker],
  ["POST /conversations/close", closeConversation],
  ["POST /shutdown", shutdown],
]);

export function findRoute(method: string | undefined, pathname: string): Route | undefined {
  return ROUTES.get(`${method} ${pathname}`);
}
