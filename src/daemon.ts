import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConversationArchiveWatcher } from "./daemon/archive-watcher.ts";
import { ConfirmedConversations } from "./daemon/confirmed-conversations.ts";
import { type BuildIdentity, runningBuild } from "./daemon/daemon-build.ts";
import { createRequestHandler } from "./daemon/daemon-routes.ts";
import { acquireDaemonLock, listenUnixSocketSafely } from "./daemon/daemon-socket.ts";
import type { FileLockHandle } from "./daemon/file-lock.ts";
import {
  FileWorkerStore,
  lockStateDir,
  resolveStateDir,
  stateDirs,
} from "./daemon/file-worker-store.ts";
import { type Host, parseHost } from "./daemon/host.ts";
import { IdleTimer, resolveIdleTimeoutMs } from "./daemon/idle-timer.ts";
import { type OsNotification, showOsNotification } from "./daemon/os-notification.ts";
import {
  notificationsEnabled,
  type PermissionNeeded,
  permissionNotification,
} from "./daemon/permission-notification.ts";
import {
  DaemonAlreadyRunningError,
  ensurePrivateDirs,
  getRuntimeDir,
  getSocketPath,
  removeRuntimeInfo,
  writeRuntimeInfo,
} from "./daemon/runtime.ts";
import type { RuntimeInfo } from "./types.ts";
import { WorkerManager, type WorkerManagerOptions } from "./workers/worker-manager.ts";

export interface DaemonServerOptions extends WorkerManagerOptions {
  runtimeDir?: string;
  /** Where workers are saved; defaults to what `resolveStateDir` picks. */
  stateDir?: string;
  transport?: "unix" | "tcp";
  writeRuntimeFile?: boolean;
  archivePollIntervalMs?: number;
  lsAddress?: string;
  csrfToken?: string;
  archiveFetch?: typeof fetch;
  /** Exit after this long with nothing to do; 0 disables. Defaults to the environment. */
  idleTimeoutMs?: number;
  /** Reported by `/health`; defaults to the running code. */
  build?: BuildIdentity;
  /** Shows a notification to the user; defaults to the operating system's. */
  notify?: (notification: OsNotification) => void;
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

/** A limit set in the environment: a non-negative integer, or undefined for anything else. */
function readLimitFromEnv(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const limit = Number(raw);
  return Number.isInteger(limit) && limit >= 0 ? limit : undefined;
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
  stateLock: FileLockHandle | null;
}

export async function startDaemon(options: DaemonServerOptions = {}): Promise<RunningDaemon> {
  const telraHost = parseHost(process.env.TELRA_HOST);
  const runtimeDir = options.runtimeDir ?? getRuntimeDir();
  const stateDir = options.stateDir ?? resolveStateDir(runtimeDir);
  // All at once, which leaves the later checks of each with nothing to start.
  ensurePrivateDirs([runtimeDir, ...stateDirs(stateDir)]);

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
    stateLock: null,
  };

  try {
    return await startDaemonWithLock(
      options,
      { runtimeDir, stateDir, telraHost },
      daemonLock,
      onProcessExit,
      state,
    );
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
    state.stateLock?.release();
    daemonLock.release();
    throw err;
  }
}

async function startDaemonWithLock(
  options: DaemonServerOptions,
  { runtimeDir, stateDir, telraHost }: { runtimeDir: string; stateDir: string; telraHost: Host },
  daemonLock: FileLockHandle,
  onProcessExit: () => void,
  state: DaemonStartupState,
): Promise<RunningDaemon> {
  const { token, socketPath } = state;
  const processPerSession =
    options.processPerSession ?? process.env.TELRA_PROCESS_PER_SESSION === "1";
  const maxSpawnDepth = options.maxSpawnDepth ?? readLimitFromEnv("TELRA_MAX_SPAWN_DEPTH");
  const maxAutoMentionHops =
    options.maxAutoMentionHops ?? readLimitFromEnv("TELRA_MAX_AUTO_MENTION_HOPS");

  // A lock left by an exit that skipped `release` is reclaimed, as its process is gone.
  state.stateLock = lockStateDir(stateDir);
  const store = new FileWorkerStore(stateDir);
  const manager = new WorkerManager({
    store,
    acpCommand: options.acpCommand,
    acpArgs: options.acpArgs,
    acpEnv: options.acpEnv,
    sandbox: options.sandbox ?? true,
    processPerSession,
    enableLoopbackMcp: options.enableLoopbackMcp ?? true,
    enableAutoMentionHandoff: options.enableAutoMentionHandoff,
    maxAutoMentionHops,
    maxSpawnDepth,
    maxClosedWorkers: options.maxClosedWorkers,
    agentsDir: options.agentsDir,
    cancelSettleTimeoutMs: options.cancelSettleTimeoutMs,
    acpRequestTimeoutMs: options.acpRequestTimeoutMs,
  });
  state.manager = manager;
  if (notificationsEnabled(process.env)) {
    const notify = options.notify ?? showOsNotification;
    manager.on("permission_needed", (needed: PermissionNeeded) =>
      notify(permissionNotification(needed)),
    );
  }
  await manager.start();
  state.managerStarted = true;

  const archiveWatcher = new ConversationArchiveWatcher({
    getConversationIds: () => manager.listTrackedConversationIds(),
    onConversationArchived: (conversationId) => {
      manager.closeConversation(conversationId);
    },
    confirmedConversations: new ConfirmedConversations(stateDir),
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
  // A turn can end with no request, and the idle period counts from its end.
  manager.on("worker_status", () => idleTimer.restartPeriod());
  const server = http.createServer(
    createRequestHandler({
      token,
      idleTimer,
      daemon: {
        manager,
        archiveWatcher,
        startedAt,
        build: options.build ?? runningBuild(),
        processPerSession,
        // The request asking is one of them.
        isIdle: () => idleTimer.openRequests <= 1 && !manager.holdsUnfinishedWork(),
        shutdown: () => void closeImpl(),
      },
    }),
  );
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
      telraHost,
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
      telraHost,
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
    state.stateLock?.release();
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
