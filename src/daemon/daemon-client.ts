import http from "node:http";
import type { RuntimeInfo } from "../types.ts";

export function daemonHttpRequest<T = unknown>(
  info: RuntimeInfo,
  method: "GET" | "POST",
  urlPath: string,
  body?: unknown,
  timeoutMs = 15_000,
): Promise<{ status: number; data: T }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${info.token}`,
    };
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload));
    }

    const reqOptions: http.RequestOptions =
      info.transport === "unix"
        ? {
            socketPath: info.socketPath,
            path: urlPath,
            method,
            headers,
            timeout: timeoutMs,
          }
        : {
            host: info.host ?? "127.0.0.1",
            port: info.port,
            path: urlPath,
            method,
            headers,
            timeout: timeoutMs,
          };

    const req = http.request(reqOptions, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          const data = text ? (JSON.parse(text) as T) : ({} as T);
          resolve({ status: res.statusCode ?? 200, data });
        } catch {
          reject(new Error(`Invalid JSON from daemon (${res.statusCode}): ${text.slice(0, 200)}`));
        }
      });
    });

    req.on("timeout", () => {
      req.destroy(new Error(`Daemon request timed out after ${timeoutMs}ms: ${method} ${urlPath}`));
    });
    req.on("error", reject);

    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export interface DaemonHealthProbe {
  healthy: boolean;
  errorCode?: string;
  errorMessage?: string;
}

export async function probeDaemonHealth(info: RuntimeInfo): Promise<DaemonHealthProbe> {
  try {
    const res = await daemonHttpRequest<{ ok?: boolean }>(info, "GET", "/health", undefined, 1_500);
    if (res.status === 200 && res.data?.ok === true) {
      return { healthy: true };
    }
    return { healthy: false, errorMessage: `HTTP ${res.status}` };
  } catch (err) {
    const errno = err as NodeJS.ErrnoException | undefined;
    return {
      healthy: false,
      errorCode: typeof errno?.code === "string" ? errno.code : undefined,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function isDaemonHealthy(info: RuntimeInfo): Promise<boolean> {
  return (await probeDaemonHealth(info)).healthy;
}

export async function syncLsConnectionFromEnv(
  info: RuntimeInfo,
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<boolean> {
  const env = options?.env ?? process.env;
  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS?.trim() ?? "";
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim() ?? "";
  if (!lsAddress || !csrfToken) {
    return false;
  }
  try {
    const res = await daemonHttpRequest<{ ok?: boolean }>(
      info,
      "POST",
      "/archive-watcher/config",
      { ls_address: lsAddress, csrf_token: csrfToken },
      options?.timeoutMs ?? 1_000,
    );
    return res.status === 200 && res.data?.ok === true;
  } catch {
    return false;
  }
}
