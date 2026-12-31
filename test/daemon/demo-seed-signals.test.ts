import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const SEEDER = fileURLToPath(new URL("../../scripts/demo/seed-demo.ts", import.meta.url));
const SEEDED_MARKER = "Press Ctrl+C to stop.";
const SEED_TIMEOUT_MS = 60_000;
const FILE_POLL_MS = 5;
/** Enough workers that seeding is still under way when a signal sent early in it arrives. */
const SLOW_SEED_ARGS = ["--conversations", "20", "--workers", "4"];
// Windows has no catchable signals to send: `kill` ends the process at once.
const SIGNAL_TEST_OPTIONS = { skip: process.platform === "win32", timeout: SEED_TIMEOUT_MS };

/** Runs the real seeder with its runtime and temporary files under a directory of its own. */
function startSeeder(t: TestContext, args: string[] = []) {
  // Short, so that the daemon's socket path fits the Unix limit.
  const root = fs.mkdtempSync("/tmp/telra-seed-");
  const runtimeDir = path.join(root, "run");
  const seeder = spawn(process.execPath, [SEEDER, "--runtime-dir", runtimeDir, ...args], {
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
  return { seeder, root, runtimeDir, exited };
}

async function assertCleanedUp({ root, runtimeDir, exited }: ReturnType<typeof startSeeder>) {
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(fs.readdirSync(runtimeDir), []);
  assert.deepEqual(
    fs.readdirSync(root).filter((name) => name.startsWith("telra-demo-state-")),
    [],
  );
}

test(
  "the demo seeder finishes its cleanup when a second signal arrives",
  SIGNAL_TEST_OPTIONS,
  async (t) => {
    const run = startSeeder(t);
    const { seeder } = run;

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

    await assertCleanedUp(run);
  },
);

function hasSavedWorker(root: string): boolean {
  return fs
    .readdirSync(root)
    .filter((name) => name.startsWith("telra-demo-state-"))
    .map((name) => path.join(root, name, "workers"))
    .some((workers) => fs.existsSync(workers) && fs.readdirSync(workers).length > 0);
}

type SeederRun = ReturnType<typeof startSeeder>;

// What first appears at each stage of seeding.
const STAGES: ReadonlyArray<[string, (run: SeederRun) => boolean]> = [
  [
    "its daemon is starting",
    ({ runtimeDir }) => fs.existsSync(path.join(runtimeDir, "demo-scenarios.json")),
  ],
  ["its workers are being seeded", ({ root }) => hasSavedWorker(root)],
];

for (const [stage, hasReached] of STAGES) {
  test(
    `the demo seeder cleans up after a signal while ${stage}`,
    SIGNAL_TEST_OPTIONS,
    async (t) => {
      const run = startSeeder(t, SLOW_SEED_ARGS);
      const { seeder } = run;
      let output = "";
      seeder.stdout.on("data", (chunk) => {
        output += String(chunk);
      });

      while (!hasReached(run)) {
        assert.equal(seeder.exitCode, null, "the seeder exited before the signal");
        await delay(FILE_POLL_MS);
      }
      seeder.kill("SIGINT");

      await assertCleanedUp(run);
      assert.ok(!output.includes(SEEDED_MARKER), "the signal arrived after seeding had finished");
    },
  );
}
