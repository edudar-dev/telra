import fs from "node:fs";
import type http from "node:http";
import net from "node:net";
import {
  type FileLockHandle,
  isLiveLockHeld,
  readLockFile,
  tryAcquireFileLock,
} from "./file-lock.ts";
import { DaemonAlreadyRunningError, getDaemonLockPath, readRuntimeInfo } from "./runtime.ts";

function getOtherDaemonPid(runtimeDir: string): number | undefined {
  try {
    const pid = readRuntimeInfo(runtimeDir)?.pid;
    return pid !== undefined && pid !== process.pid ? pid : undefined;
  } catch {
    return undefined;
  }
}

export async function acquireDaemonLock(runtimeDir: string): Promise<FileLockHandle> {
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

export async function listenUnixSocketSafely(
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
