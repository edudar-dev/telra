import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AcpTimeoutError } from "./acp-client.ts";
import { ConversationArchiveWatcher, normalizeLoopbackLsUrl } from "./archive-watcher.ts";
import { IdleTimer, resolveIdleTimeoutMs } from "./idle-timer.ts";
import {
  DaemonAlreadyRunningError,
  type FileLockHandle,
  ensurePrivateDir,
  getDaemonLockPath,
  getRuntimeDir,
  getSocketPath,
  isLiveLockHeld,
  readLockFile,
  readRuntimeInfo,
  removeRuntimeInfo,
  tryAcquireFileLock,
  writeRuntimeInfo,
} from "./runtime.ts";
import {
  VALID_WAIT_MODES,
  WorkerError,
  type RuntimeInfo,
  type SpawnWorkerInput,
  type WaitMode,
  type WorkerConfigInput,
} from "./types.ts";
import { VERSION } from "./version.ts";
import { WorkerManager, type WorkerManagerOptions } from "./worker-manager.ts";

export interface DaemonServerOptions extends WorkerManagerOptions {
  runtimeDir?: string;
  transport?: "unix" | "tcp";
  writeRuntimeFile?: boolean;
  archivePollIntervalMs?: number;
  lsAddress?: string;
  csrfToken?: string;
  archiveFetch?: typeof fetch;
  /** Exit after this long with nothing to do; 0 disables. Defaults to the environment. */
  idleTimeoutMs?: number;
  /** Called once an idle exit has released everything. */
  onIdleExit?: () => void;
}

export interface RunningDaemon {
  server: http.Server;
  manager: WorkerManager;
  archiveWatcher: ConversationArchiveWatcher;
  info: RuntimeInfo;
  close: () => Promise<void>;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text) as Record<string, unknown>);
      } catch (err) {
        reject(new WorkerError("INVALID_JSON", `Invalid JSON body: ${err}`, undefined, 400));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

function getOtherDaemonPid(runtimeDir: string): number | undefined {
  try {
    const pid = readRuntimeInfo(runtimeDir)?.pid;
    return pid !== undefined && pid !== process.pid ? pid : undefined;
  } catch {
    return undefined;
  }
}

async function acquireDaemonLock(runtimeDir: string): Promise<FileLockHandle> {
  const lockPath = getDaemonLockPath(runtimeDir);
  const reclaimPath = `${lockPath}.reclaim`;
  const deadline = Date.now() + 1_000;
  while (true) {
    const lock = tryAcquireFileLock(lockPath);
    if (lock) return lock;
    // Wait briefly when a lock is missing/stale or actively being reclaimed by another starter.
    if (Date.now() < deadline && (!isLiveLockHeld(lockPath) || isLiveLockHeld(reclaimPath))) {
      await new Promise((r) => setTimeout(r, 20));
      continue;
    }
    const holder = readLockFile(lockPath);
    throw new DaemonAlreadyRunningError(runtimeDir, holder?.pid);
  }
}

type SocketProbeResult =
  | { status: "live" }
  | { status: "stale" }
  | { status: "missing" }
  | { status: "error"; message: string };

function probeUnixSocket(socketPath: string, timeoutMs = 1_000): Promise<SocketProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: SocketProbeResult) => {
      if (settled) return;
      settled = true;
      if (result.status === "live") {
        // Send a clean FIN rather than RST so a live server does not hit ECONNRESET.
        socket.removeAllListeners("timeout");
        socket.removeAllListeners("error");
        socket.on("error", () => {});
        socket.resume();
        socket.end();
        socket.unref();
      } else {
        socket.destroy();
      }
      resolve(result);
    };
    const socket = net.createConnection(socketPath);
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish({ status: "live" }));
    socket.once("timeout", () =>
      finish({ status: "error", message: `timed out after ${timeoutMs}ms` }),
    );
    socket.once("error", (err) => {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ECONNREFUSED") {
        finish({ status: "stale" });
      } else if (code === "ENOENT") {
        finish({ status: "missing" });
      } else {
        finish({ status: "error", message: err.message });
      }
    });
  });
}

function listenUnixOnce(server: http.Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(socketPath);
  });
}

async function listenUnixSocketSafely(
  server: http.Server,
  socketPath: string,
  runtimeDir: string,
): Promise<void> {
  try {
    await listenUnixOnce(server, socketPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "EADDRINUSE") throw err;

    const probe = await probeUnixSocket(socketPath);
    if (probe.status === "live") {
      throw new DaemonAlreadyRunningError(
        runtimeDir,
        getOtherDaemonPid(runtimeDir),
        "socket is already accepting connections",
      );
    }
    if (probe.status === "error") {
      throw new Error(`Refusing to unlink existing socket ${socketPath}: ${probe.message}`);
    }
    if (probe.status === "stale") {
      try {
        fs.unlinkSync(socketPath);
      } catch (unlinkErr) {
        const unlinkCode = (unlinkErr as NodeJS.ErrnoException | undefined)?.code;
        if (unlinkCode !== "ENOENT") throw unlinkErr;
      }
    }
    try {
      await listenUnixOnce(server, socketPath);
    } catch (retryErr) {
      const retryCode = (retryErr as NodeJS.ErrnoException | undefined)?.code;
      if (retryCode === "EADDRINUSE") {
        throw new DaemonAlreadyRunningError(runtimeDir, getOtherDaemonPid(runtimeDir));
      }
      throw retryErr;
    }
  }
  try {
    fs.chmodSync(socketPath, 0o600);
  } catch {
    // Best-effort.
  }
}

interface DaemonStartupState {
  manager: WorkerManager | null;
  managerStarted: boolean;
  archiveWatcher: ConversationArchiveWatcher | null;
  archiveWatcherStarted: boolean;
  server: http.Server | null;
  serverListening: boolean;
  boundSocket: boolean;
  runtimeWritten: boolean;
  socketPath: string;
  token: string;
}

export async function startDaemon(options: DaemonServerOptions = {}): Promise<RunningDaemon> {
  const runtimeDir = options.runtimeDir ?? getRuntimeDir();
  ensurePrivateDir(runtimeDir);

  const daemonLock = await acquireDaemonLock(runtimeDir);
  const onProcessExit = () => {
    daemonLock.release();
  };
  process.once("exit", onProcessExit);

  const state: DaemonStartupState = {
    manager: null,
    managerStarted: false,
    archiveWatcher: null,
    archiveWatcherStarted: false,
    server: null,
    serverListening: false,
    boundSocket: false,
    runtimeWritten: false,
    socketPath: getSocketPath(runtimeDir),
    token: crypto.randomBytes(24).toString("hex"),
  };

  try {
    return await startDaemonWithLock(options, runtimeDir, daemonLock, onProcessExit, state);
  } catch (err) {
    if (state.archiveWatcherStarted && state.archiveWatcher) {
      state.archiveWatcher.stop();
    }
    if (state.managerStarted && state.manager) {
      await state.manager.shutdown();
    }
    if (state.serverListening && state.server) {
      await new Promise<void>((resolve) => state.server?.close(() => resolve()));
    }
    if (state.boundSocket) {
      try {
        fs.unlinkSync(state.socketPath);
      } catch {
        // Ignore.
      }
    }
    if (state.runtimeWritten) {
      removeRuntimeInfo(runtimeDir, state.token);
    }
    process.removeListener("exit", onProcessExit);
    daemonLock.release();
    throw err;
  }
}

async function startDaemonWithLock(
  options: DaemonServerOptions,
  runtimeDir: string,
  daemonLock: FileLockHandle,
  onProcessExit: () => void,
  state: DaemonStartupState,
): Promise<RunningDaemon> {
  const { token, socketPath } = state;
  const processPerSession =
    options.processPerSession ?? process.env.TELRA_PROCESS_PER_SESSION === "1";
  const envMaxSpawnDepthRaw = process.env.TELRA_MAX_SPAWN_DEPTH;
  const envMaxSpawnDepth =
    envMaxSpawnDepthRaw !== undefined && envMaxSpawnDepthRaw.trim() !== ""
      ? Number(envMaxSpawnDepthRaw)
      : undefined;
  const maxSpawnDepth =
    options.maxSpawnDepth ??
    (typeof envMaxSpawnDepth === "number" &&
    Number.isInteger(envMaxSpawnDepth) &&
    envMaxSpawnDepth >= 0
      ? envMaxSpawnDepth
      : undefined);

  const envMaxHopsRaw = process.env.TELRA_MAX_AUTO_MENTION_HOPS;
  const envMaxHops =
    envMaxHopsRaw !== undefined && envMaxHopsRaw.trim() !== "" ? Number(envMaxHopsRaw) : undefined;
  const maxAutoMentionHops =
    options.maxAutoMentionHops ??
    (typeof envMaxHops === "number" && Number.isInteger(envMaxHops) && envMaxHops >= 0
      ? envMaxHops
      : undefined);

  const manager = new WorkerManager({
    acpCommand: options.acpCommand,
    acpArgs: options.acpArgs,
    acpEnv: options.acpEnv,
    sandbox: options.sandbox ?? true,
    processPerSession,
    enableLoopbackMcp: options.enableLoopbackMcp ?? true,
    enableAutoMentionHandoff: options.enableAutoMentionHandoff,
    maxAutoMentionHops,
    maxSpawnDepth,
    agentsDir: options.agentsDir,
    cancelSettleTimeoutMs: options.cancelSettleTimeoutMs,
    acpRequestTimeoutMs: options.acpRequestTimeoutMs,
  });
  state.manager = manager;
  await manager.start();
  state.managerStarted = true;

  const archiveWatcher = new ConversationArchiveWatcher({
    getConversationIds: () => manager.listTrackedConversationIds(),
    onConversationArchived: (conversationId) => {
      manager.closeConversation(conversationId);
    },
    intervalMs: options.archivePollIntervalMs,
    getLsAddress: options.lsAddress !== undefined ? () => options.lsAddress ?? "" : undefined,
    getCsrfToken: options.csrfToken !== undefined ? () => options.csrfToken ?? "" : undefined,
    fetchImpl: options.archiveFetch,
  });
  state.archiveWatcher = archiveWatcher;
  archiveWatcher.start();
  state.archiveWatcherStarted = true;

  const startedAt = new Date().toISOString();

  let closeImpl: () => Promise<void> = async () => {};
  const idleTimer = new IdleTimer({
    timeoutMs: resolveIdleTimeoutMs(options.idleTimeoutMs, process.env.TELRA_IDLE_TIMEOUT_MS),
    isHeld: () => manager.holdsUnfinishedWork(),
    onIdle: () => {
      // The caller is told even after a failed close: the daemon no longer listens.
      void closeImpl()
        .catch((err) => process.stderr.write(`Idle exit failed: ${err}\n`))
        .finally(() => options.onIdleExit?.());
    },
  });
  const server = http.createServer(async (req, res) => {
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

      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          version: VERSION,
          started_at: startedAt,
          process_per_session: processPerSession,
          loopback_mcp_url: manager.loopbackMcpUrl,
          acp_pid: manager.acpPid,
          archive_watcher: archiveWatcher.getStatus(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/archive-watcher/config") {
        const body = await readJsonBody(req);
        const lsAddress = typeof body.ls_address === "string" ? body.ls_address.trim() : "";
        const csrfToken = typeof body.csrf_token === "string" ? body.csrf_token.trim() : "";
        if (!lsAddress || !csrfToken) {
          throw new WorkerError(
            "INVALID_INPUT",
            "ls_address and csrf_token are required",
            undefined,
            400,
          );
        }
        if (!normalizeLoopbackLsUrl(lsAddress)) {
          throw new WorkerError(
            "INVALID_INPUT",
            "ls_address must be a loopback http(s) origin",
            undefined,
            400,
          );
        }
        const updated = archiveWatcher.updateConnection(lsAddress, csrfToken);
        if (
          updated &&
          archiveWatcher.isEnabled() &&
          manager.listTrackedConversationIds().length > 0
        ) {
          void archiveWatcher.checkOnce();
        }
        sendJson(res, 200, {
          ok: true,
          updated,
          archive_watcher: archiveWatcher.getStatus(),
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/workers") {
        const hasConv = url.searchParams.has("conversation_id");
        const strict = hasConv || url.searchParams.get("scope") === "strict";
        const conversationId = hasConv
          ? (url.searchParams.get("conversation_id") ?? "")
          : undefined;
        sendJson(res, 200, { workers: manager.listWorkers(conversationId, { strict }) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/workers/spawn") {
        const body = await readJsonBody(req);
        if (typeof body.prompt !== "string" || !body.prompt.trim()) {
          throw new WorkerError("INVALID_INPUT", "prompt is required", undefined, 400);
        }
        if (res.destroyed || res.writableEnded) {
          return;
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
            return;
          }
          sendJson(res, 200, result);
        } finally {
          res.off("close", onClose);
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/workers/steer") {
        const body = await readJsonBody(req);
        const workerId = String(body.worker_id ?? "");
        const prompt = String(body.prompt ?? "");
        const denyPending = Boolean(body.deny_pending_and_steer ?? body.denyPendingAndSteer);
        const conversationId =
          typeof body.conversation_id === "string" ? body.conversation_id : undefined;
        if (!workerId || !prompt) {
          throw new WorkerError(
            "INVALID_INPUT",
            "worker_id and prompt are required",
            undefined,
            400,
          );
        }
        const result = await manager.steerWorker(workerId, prompt, {
          denyPendingAndSteer: denyPending,
          conversationId,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/workers/interrupt") {
        const body = await readJsonBody(req);
        const workerId = String(body.worker_id ?? "");
        const prompt = typeof body.prompt === "string" ? body.prompt : undefined;
        const conversationId =
          typeof body.conversation_id === "string" ? body.conversation_id : undefined;
        if (!workerId) {
          throw new WorkerError("INVALID_INPUT", "worker_id is required", undefined, 400);
        }
        const result = await manager.interruptWorker(workerId, prompt, conversationId);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/workers/follow-up") {
        const body = await readJsonBody(req);
        const workerId = String(body.worker_id ?? "");
        const prompt = String(body.prompt ?? "");
        const interrupt = Boolean(body.interrupt);
        const conversationId =
          typeof body.conversation_id === "string" ? body.conversation_id : undefined;
        if (!workerId || !prompt) {
          throw new WorkerError(
            "INVALID_INPUT",
            "worker_id and prompt are required",
            undefined,
            400,
          );
        }
        const result = await manager.followUpWorker(workerId, prompt, interrupt, conversationId);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/workers/permission") {
        const body = await readJsonBody(req);
        const workerId = String(body.worker_id ?? "");
        const requestId = body.request_id as string | number;
        const decision = String(body.decision ?? "deny");
        const conversationId =
          typeof body.conversation_id === "string" ? body.conversation_id : undefined;
        if (!workerId || requestId === undefined || requestId === null) {
          throw new WorkerError(
            "INVALID_INPUT",
            "worker_id and request_id are required",
            undefined,
            400,
          );
        }
        const result = manager.resolvePermission(workerId, requestId, decision, conversationId);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/workers/config") {
        const body = await readJsonBody(req);
        const workerId = String(body.worker_id ?? "");
        const conversationId =
          typeof body.conversation_id === "string" ? body.conversation_id : undefined;
        if (!workerId) {
          throw new WorkerError("INVALID_INPUT", "worker_id is required", undefined, 400);
        }
        const config: WorkerConfigInput = {
          model: typeof body.model === "string" ? body.model : undefined,
          thought_level: typeof body.thought_level === "string" ? body.thought_level : undefined,
          mode: body.mode as string | undefined,
        };
        const result = await manager.setWorkerConfig(workerId, config, conversationId);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/workers/close") {
        const body = await readJsonBody(req);
        const workerId = String(body.worker_id ?? "");
        const conversationId =
          typeof body.conversation_id === "string" ? body.conversation_id : undefined;
        if (!workerId) {
          throw new WorkerError("INVALID_INPUT", "worker_id is required", undefined, 400);
        }
        const result = await manager.closeWorker(workerId, conversationId);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/conversations/close") {
        const body = await readJsonBody(req);
        const conversationId =
          typeof body.conversation_id === "string" ? body.conversation_id.trim() : "";
        if (!conversationId) {
          throw new WorkerError("INVALID_INPUT", "conversation_id is required", undefined, 400);
        }
        const result = manager.closeConversation(conversationId);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/events") {
        const workerId = url.searchParams.get("worker_id") ?? undefined;
        const sinceSeqRaw = Number(url.searchParams.get("since_seq") ?? "0");
        const sinceSeq = Number.isFinite(sinceSeqRaw) ? sinceSeqRaw : 0;
        const conversationId = url.searchParams.get("conversation_id") ?? "";
        const includeEvents = url.searchParams.get("include_events") !== "0";
        if (url.searchParams.get("focus") === "1" && conversationId.trim()) {
          manager.recordPaneFocus(conversationId);
        }
        const diagnostics = {
          daemon_ok: true,
          daemon_version: VERSION,
          daemon_pid: process.pid,
          daemon_started_at: startedAt,
        };
        if (!includeEvents) {
          sendJson(res, 200, {
            ...manager.getPaneSummary(workerId, conversationId),
            diagnostics,
          });
          return;
        }
        sendJson(res, 200, {
          ...manager.pollEvents(workerId, sinceSeq, conversationId),
          diagnostics,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/result") {
        const workerId = url.searchParams.get("worker_id") ?? "";
        if (!workerId) {
          throw new WorkerError("INVALID_INPUT", "worker_id is required", undefined, 400);
        }
        const tailRaw = url.searchParams.get("tail_lines");
        const tailLines = tailRaw ? Number(tailRaw) : undefined;
        const allTurnsRaw = url.searchParams.get("all_turns");
        if (allTurnsRaw !== null && allTurnsRaw !== "true" && allTurnsRaw !== "false") {
          throw new WorkerError(
            "INVALID_INPUT",
            'Invalid query parameter "all_turns": expected "true" or "false"',
            undefined,
            400,
          );
        }
        const allTurns = allTurnsRaw === "true";
        const conversationId = url.searchParams.has("conversation_id")
          ? (url.searchParams.get("conversation_id") ?? "")
          : undefined;
        sendJson(res, 200, manager.getWorkerResult(workerId, tailLines, conversationId, allTurns));
        return;
      }

      if (req.method === "GET" && url.pathname === "/wait") {
        const idsParam = url.searchParams.get("ids") ?? "";
        const ids = idsParam
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const timeoutRaw = Number(url.searchParams.get("timeout") ?? "60");
        const timeoutSec = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 60;
        const conversationId = url.searchParams.get("conversation_id") ?? undefined;
        const rawMode = (url.searchParams.get("mode") ?? "any").trim().replace(/-/g, "_");
        if (!VALID_WAIT_MODES.includes(rawMode as WaitMode)) {
          throw new WorkerError(
            "INVALID_INPUT",
            `Invalid wait mode: ${rawMode} (expected one of: ${VALID_WAIT_MODES.join(", ")})`,
            undefined,
            400,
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
        if (res.destroyed) return;
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/main-messages/pop") {
        const clear = url.searchParams.get("clear") !== "0";
        const conversationId = url.searchParams.has("conversation_id")
          ? (url.searchParams.get("conversation_id") ?? "")
          : undefined;
        sendJson(res, 200, { messages: manager.getMainMessages(clear, conversationId) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/main-messages/ack") {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.message_ids)) {
          throw new WorkerError(
            "INVALID_INPUT",
            "message_ids must be an array of strings",
            undefined,
            400,
          );
        }
        const messageIds = body.message_ids.filter((id): id is string => typeof id === "string");
        const conversationId =
          typeof body.conversation_id === "string" ? body.conversation_id : undefined;
        sendJson(res, 200, manager.ackMainMessages(messageIds, conversationId));
        return;
      }

      if (req.method === "POST" && url.pathname === "/shutdown") {
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          void closeImpl();
        }, 50);
        return;
      }

      sendJson(res, 404, {
        error: { code: "NOT_FOUND", message: `Unknown route: ${url.pathname}` },
      });
    } catch (err) {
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
    } finally {
      finishRequest?.();
    }
  });
  state.server = server;

  const preferredTransport =
    options.transport ?? (process.env.TELRA_TRANSPORT === "tcp" ? "tcp" : "unix");

  const useUnix =
    preferredTransport === "unix" && socketPath.length < 100 && process.platform !== "win32";

  let info: RuntimeInfo;
  if (useUnix) {
    await listenUnixSocketSafely(server, socketPath, runtimeDir);
    state.serverListening = true;
    state.boundSocket = true;
    info = {
      transport: "unix",
      socketPath,
      token,
      pid: process.pid,
      startedAt,
      processPerSession,
    };
  } else {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, "127.0.0.1");
    });
    state.serverListening = true;
    const addr = server.address();
    const port = addr && typeof addr === "object" ? addr.port : 0;
    info = {
      transport: "tcp",
      host: "127.0.0.1",
      port,
      token,
      pid: process.pid,
      startedAt,
      processPerSession,
    };
  }

  if (options.writeRuntimeFile !== false) {
    writeRuntimeInfo(info, runtimeDir);
    state.runtimeWritten = true;
  }

  const release = async (): Promise<void> => {
    idleTimer.stop();
    archiveWatcher.stop();
    // Unpublish and stop listening before the slow part, so a new caller waits for
    // daemon.lock instead of reaching a daemon that is shutting down.
    if (state.runtimeWritten) {
      removeRuntimeInfo(runtimeDir, token);
    }
    const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    await manager.shutdown();
    await serverClosed;
    if (state.boundSocket) {
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // Ignore.
      }
    }
    process.removeListener("exit", onProcessExit);
    daemonLock.release();
  };
  let closing: Promise<void> | undefined;
  closeImpl = (): Promise<void> => {
    closing ??= release();
    return closing;
  };
  idleTimer.start();

  return { server, manager, archiveWatcher, info, close: closeImpl };
}

export async function runDaemonCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const processPerSession = argv.includes("--process-per-session");
  try {
    const daemon = await startDaemon({ processPerSession, onIdleExit: () => process.exit(0) });

    const shutdown = () => {
      void daemon.close().then(() => process.exit(0));
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } catch (err) {
    if (err instanceof DaemonAlreadyRunningError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(0);
    }
    throw err;
  }
}

function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(metaUrl);
  const normalize = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
  try {
    return normalize(fs.realpathSync.native(entry)) === normalize(fs.realpathSync.native(self));
  } catch {
    return normalize(path.resolve(entry)) === normalize(self);
  }
}

if (isMainModule(import.meta.url)) {
  await runDaemonCli();
}
