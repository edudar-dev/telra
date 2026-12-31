// The PreToolUse hook without its deadline, so that a loaded machine cannot make it skip
// the sync that a test asserts.
import { runHookCli } from "../../src/hook.ts";

const LIMIT_MS = 30_000;

runHookCli({
  timeoutMs: LIMIT_MS,
  ownerCheckTimeoutMs: LIMIT_MS,
  workerCheck: { listTimeoutMs: LIMIT_MS },
});
