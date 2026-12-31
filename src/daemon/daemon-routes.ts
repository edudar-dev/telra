import type http from "node:http";
import { AcpTimeoutError } from "../acp/acp-messages.ts";
import { type ConversationArchiveWatcher, normalizeLoopbackLsUrl } from "./archive-watcher.ts";
import type { BuildIdentity } from "./daemon-build.ts";
import type { IdleTimer } from "./idle-timer.ts";
import { readRequestBody } from "../request-body.ts";
import {
  type SpawnWorkerInput,
  VALID_WAIT_MODES,
  type WaitMode,
  type WorkerConfigInput,
  WorkerError,
} from "../types.ts";
import type { WorkerManager } from "../workers/worker-manager.ts";

/** Lets the reply to `/shutdown` leave before the daemon stops listening. */
const SHUTDOWN_DELAY_MS = 50;
const DEFAULT_WAIT_TIMEOUT_SEC = 60;

/** What the endpoints act on. */
export interface ServedDaemon {
  manager: WorkerManager;
  archiveWatcher: ConversationArchiveWatcher;
  startedAt: string;
  build: BuildIdentity;
  processPerSession: boolean;
  /** No worker or message to lose, and no request but the one being answered. */
  isIdle: () => boolean;
  shutdown: () => void;
}

interface RouteRequest {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
}

/** Returns the body of a 200 reply, or undefined when no client is left to answer. */
type Route = (request: RouteRequest, daemon: ServedDaemon) => unknown;

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const text = (await readRequestBody(req)).trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new WorkerError("INVALID_JSON", `Invalid JSON body: ${err}`, undefined, 400);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new WorkerError("INVALID_JSON", "Request body must be a JSON object", undefined, 400);
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

/** Answers with the status and error body for `err`, unless the reply is already gone. */
function sendError(res: http.ServerResponse, err: unknown): void {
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

/** Undefined when the parameter is absent, which differs from given and empty. */
function queryParam(url: URL, name: string): string | undefined {
  return url.searchParams.get(name) ?? undefined;
}

function health(
  _: RouteRequest,
  { manager, archiveWatcher, startedAt, build, processPerSession }: ServedDaemon,
) {
  return {
    ok: true,
    pid: process.pid,
    version: build.version,
    build_id: build.buildId,
    install_root: build.installRoot,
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
  if (decision === "allow_worker") {
    const editedCommand = optionalString(body.rule_command);
    return manager.allowForWorker(workerId, requestId, { editedCommand, conversationId });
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

function listWorkers({ url }: RouteRequest, { manager }: ServedDaemon) {
  const conversationId = queryParam(url, "conversation_id");
  const strict = conversationId !== undefined || queryParam(url, "scope") === "strict";
  return { workers: manager.listWorkers(conversationId, { strict }) };
}

function pollEvents({ url }: RouteRequest, { manager, startedAt, build }: ServedDaemon) {
  const workerId = queryParam(url, "worker_id");
  const sinceSeqRaw = Number(queryParam(url, "since_seq") ?? "0");
  const sinceSeq = Number.isFinite(sinceSeqRaw) ? sinceSeqRaw : 0;
  const conversationId = queryParam(url, "conversation_id") ?? "";
  if (queryParam(url, "focus") === "1" && conversationId.trim()) {
    manager.recordPaneFocus(conversationId);
  }
  const diagnostics = {
    daemon_ok: true,
    daemon_version: build.version,
    daemon_pid: process.pid,
    daemon_started_at: startedAt,
  };
  if (queryParam(url, "include_events") === "0") {
    return { ...manager.getPaneSummary(workerId, conversationId), diagnostics };
  }
  return { ...manager.pollEvents(workerId, sinceSeq, conversationId), diagnostics };
}

function workerResult({ url }: RouteRequest, { manager }: ServedDaemon) {
  const workerId = queryParam(url, "worker_id") ?? "";
  if (!workerId) {
    throw invalidInput("worker_id is required");
  }
  const tailRaw = queryParam(url, "tail_lines");
  const tailLines = tailRaw ? Number(tailRaw) : undefined;
  const allTurnsRaw = queryParam(url, "all_turns");
  if (allTurnsRaw !== undefined && allTurnsRaw !== "true" && allTurnsRaw !== "false") {
    throw invalidInput('Invalid query parameter "all_turns": expected "true" or "false"');
  }
  const conversationId = queryParam(url, "conversation_id");
  return manager.getWorkerResult(workerId, tailLines, conversationId, allTurnsRaw === "true");
}

async function waitForWorkers({ res, url }: RouteRequest, { manager }: ServedDaemon) {
  const ids = (queryParam(url, "ids") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const timeoutRaw = Number(queryParam(url, "timeout") ?? DEFAULT_WAIT_TIMEOUT_SEC);
  const timeoutSec =
    Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : DEFAULT_WAIT_TIMEOUT_SEC;
  const conversationId = queryParam(url, "conversation_id");
  const rawMode = (queryParam(url, "mode") ?? "any").trim().replace(/-/g, "_");
  if (!VALID_WAIT_MODES.includes(rawMode as WaitMode)) {
    throw invalidInput(
      `Invalid wait mode: ${rawMode} (expected one of: ${VALID_WAIT_MODES.join(", ")})`,
    );
  }
  const mode = rawMode as WaitMode;
  // A wait whose client has gone must not mark a message as delivered.
  const abandoned = new AbortController();
  res.on("close", () => abandoned.abort());
  const result = await manager.waitForEvent({
    ids,
    timeoutSec,
    conversationId,
    mode,
    signal: abandoned.signal,
  });
  return res.destroyed ? undefined : result;
}

function popMainMessages({ url }: RouteRequest, { manager }: ServedDaemon) {
  const clear = queryParam(url, "clear") !== "0";
  return { messages: manager.getMainMessages(clear, queryParam(url, "conversation_id")) };
}

async function ackMainMessages({ req }: RouteRequest, { manager }: ServedDaemon) {
  const body = await readJsonBody(req);
  if (!Array.isArray(body.message_ids)) {
    throw invalidInput("message_ids must be an array of strings");
  }
  const messageIds = body.message_ids.filter((id): id is string => typeof id === "string");
  return manager.ackMainMessages(messageIds, optionalString(body.conversation_id));
}

function shutdown(_: RouteRequest, daemon: ServedDaemon) {
  setTimeout(() => daemon.shutdown(), SHUTDOWN_DELAY_MS);
  return { ok: true };
}

/** Stops before replying, so that no later request can add work that would be lost. */
function shutdownIfIdle({ res }: RouteRequest, daemon: ServedDaemon) {
  if (!daemon.isIdle()) return { stopping: false };
  // A kept-alive connection would hold the closing server, and so the process, open.
  res.setHeader("Connection", "close");
  daemon.shutdown();
  return { stopping: true };
}

const ROUTES: ReadonlyMap<string, Route> = new Map<string, Route>([
  ["GET /health", health],
  ["POST /archive-watcher/config", configureArchiveWatcher],
  ["GET /workers", listWorkers],
  ["POST /workers/spawn", spawnWorker],
  ["POST /workers/steer", steerWorker],
  ["POST /workers/interrupt", interruptWorker],
  ["POST /workers/follow-up", followUpWorker],
  ["POST /workers/permission", resolvePermission],
  ["POST /workers/config", configureWorker],
  ["POST /workers/close", closeWorker],
  ["POST /conversations/close", closeConversation],
  ["GET /events", pollEvents],
  ["GET /result", workerResult],
  ["GET /wait", waitForWorkers],
  ["POST /main-messages/pop", popMainMessages],
  ["POST /main-messages/ack", ackMainMessages],
  ["POST /shutdown", shutdown],
  ["POST /shutdown-if-idle", shutdownIfIdle],
]);

export function createRequestHandler({
  token,
  idleTimer,
  daemon,
}: {
  token: string;
  idleTimer: IdleTimer;
  daemon: ServedDaemon;
}): http.RequestListener {
  return async (req, res) => {
    let finishRequest: (() => void) | undefined;
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const auth = req.headers.authorization ?? "";
      const provided = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (!provided || provided !== token) {
        sendJson(res, 401, { error: { code: "UNAUTHORIZED", message: "Invalid Bearer token" } });
        return;
      }
      finishRequest = idleTimer.beginRequest();

      const route = ROUTES.get(`${req.method} ${url.pathname}`);
      if (!route) {
        sendJson(res, 404, {
          error: { code: "NOT_FOUND", message: `Unknown route: ${url.pathname}` },
        });
        return;
      }
      const reply = await route({ req, res, url }, daemon);
      if (reply !== undefined) sendJson(res, 200, reply);
    } catch (err) {
      sendError(res, err);
    } finally {
      finishRequest?.();
    }
  };
}
