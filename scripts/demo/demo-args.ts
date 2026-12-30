import path from "node:path";
import { getRuntimeDir } from "../../src/daemon/runtime.ts";

export interface SeedCliOptions {
  conversations: number;
  conversationIds: string[];
  minWorkers: number;
  maxWorkers: number;
  seed: number;
  runtimeDir: string;
  replace: boolean;
  attach: boolean;
  json: boolean;
}

function parsePositiveInt(raw: string | undefined, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${flag} must be a positive integer (got "${raw ?? ""}")`);
  }
  return n;
}

function parseNonNegativeInt(raw: string | undefined, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`${flag} must be a non-negative integer (got "${raw ?? ""}")`);
  }
  return n;
}

function requireFlagValue(raw: string | undefined, flag: string): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || trimmed.startsWith("-")) {
    throw new Error(`${flag} requires a value`);
  }
  return trimmed;
}

function usage(): void {
  process.stderr.write(
    [
      "Usage:",
      "  node scripts/demo/seed-demo.ts [options]",
      "",
      "Options:",
      "  --conversations <n>      Number of random demo conversations (default: 3)",
      "  --conversation-id <id>   Explicit conversation ID to populate (repeatable)",
      "  --workers <n>            Exact number of workers per conversation",
      "  --min-workers <n>        Minimum random workers per conversation (default: 2)",
      "  --max-workers <n>        Maximum random workers per conversation (default: 4)",
      "  --seed <n>               Numeric PRNG seed for reproducible output",
      "  --runtime-dir <dir>      Target daemon runtime dir (default: TELRA_RUNTIME_DIR or /tmp/telra-<uid>)",
      "  --replace                Stop any existing daemon in runtime-dir before starting demo daemon",
      "  --attach                 Populate into an already-running daemon without starting a new one",
      "  --json                   Print seeded summary as JSON",
      "  -h, --help               Show this help",
      "",
      "Examples:",
      "  npm run demo:seed -- --replace",
      "  npm run demo:seed -- --conversation-id conv-local-test --workers 4 --seed 42 --replace",
      "  npm run demo:seed -- --runtime-dir /tmp/telra-demo --conversations 4",
      "",
    ].join("\n"),
  );
}

export function parseArgs(argv: string[]): SeedCliOptions {
  let conversations: number | null = null;
  const conversationIds: string[] = [];
  let minWorkers = 2;
  let maxWorkers = 4;
  let seed = Math.floor(Date.now() % 1_000_000);
  let runtimeDir = getRuntimeDir();
  let replace = false;
  let attach = false;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    const next = argv[i + 1];

    if (arg === "-h" || arg === "--help") {
      usage();
      process.exit(0);
    } else if (arg === "--conversations") {
      conversations = parsePositiveInt(next, "--conversations");
      i++;
    } else if (arg.startsWith("--conversations=")) {
      conversations = parsePositiveInt(arg.slice(16), "--conversations");
    } else if (arg === "--conversation-id") {
      conversationIds.push(requireFlagValue(next, "--conversation-id"));
      i++;
    } else if (arg.startsWith("--conversation-id=")) {
      conversationIds.push(requireFlagValue(arg.slice(18), "--conversation-id"));
    } else if (arg === "--workers") {
      const exact = parsePositiveInt(next, "--workers");
      minWorkers = exact;
      maxWorkers = exact;
      i++;
    } else if (arg.startsWith("--workers=")) {
      const exact = parsePositiveInt(arg.slice(10), "--workers");
      minWorkers = exact;
      maxWorkers = exact;
    } else if (arg === "--min-workers") {
      minWorkers = parsePositiveInt(next, "--min-workers");
      i++;
    } else if (arg.startsWith("--min-workers=")) {
      minWorkers = parsePositiveInt(arg.slice(14), "--min-workers");
    } else if (arg === "--max-workers") {
      maxWorkers = parsePositiveInt(next, "--max-workers");
      i++;
    } else if (arg.startsWith("--max-workers=")) {
      maxWorkers = parsePositiveInt(arg.slice(14), "--max-workers");
    } else if (arg === "--seed") {
      seed = parseNonNegativeInt(next, "--seed");
      i++;
    } else if (arg.startsWith("--seed=")) {
      seed = parseNonNegativeInt(arg.slice(7), "--seed");
    } else if (arg === "--runtime-dir") {
      runtimeDir = path.resolve(requireFlagValue(next, "--runtime-dir"));
      i++;
    } else if (arg.startsWith("--runtime-dir=")) {
      runtimeDir = path.resolve(requireFlagValue(arg.slice(14), "--runtime-dir"));
    } else if (arg === "--replace") {
      replace = true;
    } else if (arg === "--attach") {
      attach = true;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (replace && attach) {
    throw new Error("--replace and --attach cannot be used together");
  }
  if (minWorkers > maxWorkers) {
    maxWorkers = minWorkers;
  }

  const cleanedIds = conversationIds.filter(Boolean);
  const effectiveConversations = conversations ?? (cleanedIds.length > 0 ? cleanedIds.length : 3);

  return {
    conversations: effectiveConversations,
    conversationIds: cleanedIds,
    minWorkers,
    maxWorkers,
    seed,
    runtimeDir,
    replace,
    attach,
    json,
  };
}
