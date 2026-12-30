// Giving up on a spawn when its caller aborts it.

import { WorkerError } from "../types.ts";

export function createSpawnCancelledError(signal?: AbortSignal): WorkerError {
  const reason: unknown = signal?.reason;
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason.trim()
        ? reason.trim()
        : "Spawn cancelled before completion";
  return new WorkerError("SPAWN_CANCELLED", message, undefined, 499);
}

export function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(createSpawnCancelledError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => {});
      reject(createSpawnCancelledError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}
