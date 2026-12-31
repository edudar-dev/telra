import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SEEDER = fileURLToPath(new URL("../../scripts/demo/seed-demo.ts", import.meta.url));
const SEEDED_MARKER = "Press Ctrl+C to stop.";
const SEED_TIMEOUT_MS = 60_000;

test("the demo seeder finishes its cleanup when a second signal arrives", {
  // Windows has no catchable signals to send: `kill` ends the process at once.
  skip: process.platform === "win32",
  timeout: SEED_TIMEOUT_MS,
}, async (t) => {
  // Short, so that the daemon's socket path fits the Unix limit.
  const root = fs.mkdtempSync("/tmp/telra-seed-");
  const runtimeDir = path.join(root, "run");
  const seeder = spawn(process.execPath, [SEEDER, "--runtime-dir", runtimeDir], {
    env: { ...process.env, TMPDIR: root },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(seeder, "exit");
  t.after(async () => {
    if (seeder.exitCode === null && seeder.signalCode === null) {
      seeder.kill("SIGKILL");
      await exited;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  let output = "";
  for await (const chunk of seeder.stdout.iterator({ destroyOnReturn: false })) {
    output += String(chunk);
    if (output.includes(SEEDED_MARKER)) break;
  }
  assert.ok(output.includes(SEEDED_MARKER), "the seeder exited before it finished seeding");
  seeder.stdout.resume();

  // Two different signals, because two of the same kind can merge into one while pending.
  seeder.kill("SIGINT");
  seeder.kill("SIGTERM");

  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(fs.readdirSync(runtimeDir), []);
  assert.deepEqual(
    fs.readdirSync(root).filter((name) => name.startsWith("telra-demo-state-")),
    [],
  );
});
