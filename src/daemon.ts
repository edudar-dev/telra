import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AcpTimeoutError } from "./acp-client.ts";
import { ConversationArchiveWatcher, normalizeLoopbackLsUrl } from "./archive-watcher.ts";
import {
  ensurePrivateDir,
  getRuntimeDir,
  getSocketPath,
  removeRuntimeInfo,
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

export async function startDaemon(options: DaemonServerOptions = {}): Promise<RunningDaemon> {
  const runtimeDir = options.runtimeDir ?? getRuntimeDir();
  ensurePrivateDir(runtimeDir);

  const token = crypto.randomBytes(24).toString("hex");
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
  await manager.start();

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
  archiveWatcher.start();

  const startedAt = new Date().toISOString();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const auth = req.headers.authorization ?? "";
      const provided = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (!provided || provided !== token) {
        sendJson(res, 401, { error: { code: "UNAUTHORIZED", message: "Invalid Bearer token" } });
        return;
      }

      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          version: VERSION,
          started_at: startedAt,
          process_per_session: processPerSession,
          loopback_mcp_url: manager.loopbackMcpUrl,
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
          mode: typeof body.mode === "string" ? body.mode : undefined,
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
        if (url.searchParams.get("focus") === "1" && conversationId.trim()) {
          manager.recordPaneFocus(conversationId);
        }
        sendJson(res, 200, {
          ...manager.pollEvents(workerId, sinceSeq, conversationId),
          diagnostics: {
            daemon_ok: true,
            daemon_version: VERSION,
            daemon_pid: process.pid,
            daemon_started_at: startedAt,
          },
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
        const conversationId = url.searchParams.has("conversation_id")
          ? (url.searchParams.get("conversation_id") ?? "")
          : undefined;
        sendJson(res, 200, manager.getWorkerResult(workerId, tailLines, conversationId));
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
        const result = await manager.waitForEvent({ ids, timeoutSec, conversationId, mode });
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
          void close();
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
    }
  });

  const preferredTransport =
    options.transport ?? (process.env.TELRA_TRANSPORT === "tcp" ? "tcp" : "unix");

  const socketPath = getSocketPath(runtimeDir);
  const useUnix =
    preferredTransport === "unix" && socketPath.length < 100 && process.platform !== "win32";

  let info: RuntimeInfo;
  if (useUnix) {
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // Ignore missing socket.
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        try {
          fs.chmodSync(socketPath, 0o600);
        } catch {
          // Best-effort.
        }
        resolve();
      });
    });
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
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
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
  }

  let closing = false;
  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    archiveWatcher.stop();
    await manager.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (useUnix) {
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // Ignore.
      }
    }
    if (options.writeRuntimeFile !== false) {
      removeRuntimeInfo(runtimeDir);
    }
  };

  return { server, manager, archiveWatcher, info, close };
}

export async function runDaemonCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const processPerSession = argv.includes("--process-per-session");
  const daemon = await startDaemon({ processPerSession });

  const shutdown = () => {
    void daemon.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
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
