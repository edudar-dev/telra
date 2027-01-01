import type { SessionChoices } from "../../src/types.ts";

export const FIXED_NOW = "2026-12-27T12:00:00.000Z";
export const FIXED_NOW_MS = Date.parse(FIXED_NOW);

function isoOffset(secondsAgo: number): string {
  return new Date(FIXED_NOW_MS - secondsAgo * 1000).toISOString();
}

export interface MockWorker {
  config_options?: SessionChoices;
  worker_id: string;
  parent_worker_id?: string;
  depth?: number;
  name: string;
  status: "starting" | "running" | "steering" | "idle" | "needs_permission" | "error" | "closed";
  model: string;
  thought_level: string;
  mode: "default" | "auto" | "accept-edits" | "always-proceed" | "plan";
  last_seq: number;
  context_usage?: { used: number; size: number };
  warnings?: string[];
}

export interface MockEvent {
  seq: number;
  ts: string;
  type:
    | "user_prompt"
    | "thought_chunk"
    | "assistant_chunk"
    | "tool_call"
    | "tool_call_update"
    | "diff"
    | "user_steer"
    | "user_steer_applied"
    | "peer_message"
    | "peer_message_updated"
    | "error"
    | "permission_resolved"
    | "status";
  text?: string;
  status?: string;
  tool_call_id?: string;
  title?: string;
  raw_input?: unknown;
  raw_output?: unknown;
  path?: string;
  old_text?: string;
  new_text?: string;
  sender?: string;
  recipient?: string;
  target_seq?: number;
}

export interface MockPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface MockPermission {
  request_id: string;
  tool_call_id: string;
  title: string;
  options?: MockPermissionOption[];
  worker_rule?:
    | { kind: "command"; command: string }
    | { kind: "tool"; server: string; tool: string };
}

export interface MockConversation {
  conversation_id: string;
  worker_count: number;
  active_count: number;
  pending_permissions: number;
  worker_names: string[];
  last_activity_at: string;
}

export interface MockDiagnostics {
  mcp_version?: string;
  daemon_version?: string;
  daemon_ok?: boolean;
  daemon_pid?: number;
  daemon_started_at?: string;
}

export interface MockPollPayload {
  conversation_id: string | null;
  workers: MockWorker[];
  active_worker_id: string | null;
  events: MockEvent[];
  pending_permissions: MockPermission[];
  next_seq: number;
  main_messages?: Array<Record<string, unknown>>;
  available_conversations?: MockConversation[];
  focus_seq?: number;
  focus_conversation_id?: string | null;
  diagnostics?: MockDiagnostics;
}

export const AGENT_CHOICES: SessionChoices = {
  model: ["Neon", "Carbon", "Helium", "Hydrogen"].map((name) => ({
    value: `gemini-${name.toLowerCase()}`,
    name: `Gemini ${name}`,
  })),
  thought_level: ["gemini-neon", "gemini-carbon", "gemini-helium", "gemini-hydrogen"].flatMap(
    (group) => [
      { group, value: "low", name: "Low" },
      { group, value: "medium", name: "Medium" },
      { group, value: "high", name: "High" },
      ...(group === "gemini-carbon" ? [] : [{ group, value: "xhigh", name: "Extra High" }]),
    ],
  ),
  mode: [
    { value: "default", name: "Request Review" },
    { value: "accept-edits", name: "Accept Edits" },
    { value: "auto", name: "Auto" },
    { value: "always-proceed", name: "Turbo" },
  ],
};

export const WORKER_AUTH: MockWorker = {
  config_options: AGENT_CHOICES,
  worker_id: "w-auth-1",
  name: "auth-auditor",
  status: "idle",
  model: "gemini-helium",
  thought_level: "high",
  mode: "auto",
  last_seq: 10,
  context_usage: { used: 53000, size: 200000 },
};

export const WORKER_UI: MockWorker = {
  config_options: AGENT_CHOICES,
  worker_id: "w-ui-2",
  name: "ui-polisher",
  status: "running",
  model: "gemini-neon",
  thought_level: "medium",
  mode: "default",
  last_seq: 4,
};

export const WORKER_DB: MockWorker = {
  config_options: AGENT_CHOICES,
  worker_id: "w-db-3",
  name: "db-migrator",
  status: "needs_permission",
  model: "gemini-carbon",
  thought_level: "low",
  mode: "default",
  last_seq: 6,
};

export const WORKER_ERR: MockWorker = {
  config_options: AGENT_CHOICES,
  worker_id: "w-err-4",
  name: "ci-fixer",
  status: "error",
  model: "gemini-hydrogen",
  thought_level: "xhigh",
  mode: "accept-edits",
  last_seq: 4,
  warnings: ["Effort 'xhigh' downgraded to 'high' by backend"],
};

export const AUTH_EVENTS: MockEvent[] = [
  {
    seq: 1,
    ts: isoOffset(42),
    type: "user_prompt",
    text: "Audit the session refresh middleware for race conditions and fix parallel rotation.",
  },
  {
    seq: 2,
    ts: isoOffset(40),
    type: "thought_chunk",
    text: "Inspecting refresh-token locking across concurrent 401 retries.",
  },
  {
    seq: 3,
    ts: isoOffset(38),
    type: "tool_call",
    tool_call_id: "tc-grep-1",
    title: "grep_search src/auth",
    status: "in_progress",
    raw_input: { pattern: "refreshToken", path: "src/auth" },
  },
  {
    seq: 4,
    ts: isoOffset(36),
    type: "tool_call_update",
    tool_call_id: "tc-grep-1",
    title: "grep_search src/auth",
    status: "completed",
    raw_output: { matches: 3, files: ["src/auth/middleware.ts"] },
  },
  {
    seq: 5,
    ts: isoOffset(32),
    type: "diff",
    path: "src/auth/middleware.ts",
    old_text: "const next = await refreshToken(session.id);",
    new_text: "const next = await singleFlight(session.id, () => refreshToken(session.id));",
  },
  {
    seq: 6,
    ts: isoOffset(26),
    type: "user_steer",
    status: "applied",
    text: "Evict the singleFlight entry on rejection so retries recover.",
  },
  {
    seq: 7,
    ts: isoOffset(22),
    type: "assistant_chunk",
    text: "### Findings\nWrapped `refreshToken()` in a per-session `singleFlight` lock and evicted entries on rejection.\n\n- Added 5x parallel retry test\n- Verified cookie cleanup\n\n```ts\nexport async function refresh(id: string) {\n  return singleFlight(id, () => rotate(id));\n}\n```",
  },
  {
    seq: 8,
    ts: isoOffset(16),
    type: "peer_message",
    sender: "w-ui-2",
    recipient: "w-auth-1",
    status: "received",
    text: "Auth badge copy is ready once middleware lands.",
  },
  {
    seq: 9,
    ts: isoOffset(12),
    type: "user_steer",
    status: "pending",
    text: "Also double-check expired refresh cookie handling.",
  },
];

export const PERMISSION_EVENTS: MockEvent[] = [
  {
    seq: 1,
    ts: isoOffset(20),
    type: "user_prompt",
    text: "Generate and dry-run the index migration for conversation_events.",
  },
  {
    seq: 2,
    ts: isoOffset(16),
    type: "tool_call",
    tool_call_id: "tc-db-1",
    title: "read migrations/add_conv_idx.sql",
    status: "completed",
    raw_output: { statements: 2, usesConcurrently: true },
  },
  {
    seq: 3,
    ts: isoOffset(10),
    type: "assistant_chunk",
    text: "Prepared `CREATE INDEX CONCURRENTLY idx_events_conv_seq` with zero table locks.",
  },
];

export const PENDING_PERMISSIONS: MockPermission[] = [
  {
    request_id: "perm-req-1",
    tool_call_id: "tc-db-exec",
    title: "Run shell command: npm run db:migrate -- --dry-run --env=staging",
    options: [
      { optionId: "allow_once", kind: "allow_once", name: "Allow" },
      { optionId: "reject_once", kind: "reject_once", name: "Deny" },
    ],
  },
];

export const ERROR_EVENTS: MockEvent[] = [
  {
    seq: 1,
    ts: isoOffset(30),
    type: "user_prompt",
    text: "Investigate why CI lint checks failed on the latest PR.",
  },
  {
    seq: 2,
    ts: isoOffset(24),
    type: "tool_call",
    tool_call_id: "tc-ci-1",
    title: "run npm run lint",
    status: "failed",
    raw_output: { exitCode: 1 },
  },
  {
    seq: 3,
    ts: isoOffset(18),
    type: "error",
    text: "CI check failed: biome lint reported 2 unused imports in scripts/old-tool.ts",
  },
];

export const LARGE_PROMPT_EVENTS: MockEvent[] = [
  {
    seq: 1,
    ts: isoOffset(30),
    type: "user_prompt",
    text: "Investigate the release build failure on the arm64 runner. The asset embedding plugin is built for the target triple rather than the host, so it cannot execute without emulation. Reproduce it locally, identify which build setting selects the triple, propose a fix that keeps the universal binary, and report which checks you ran, which you skipped and why. Do not change unrelated targets or bump dependency versions while doing so.",
  },
  { seq: 2, ts: isoOffset(20), type: "assistant_chunk", text: "Reproducing the failure now." },
  { seq: 3, ts: isoOffset(10), type: "user_prompt", text: "Ship it." },
];

export const MULTI_CONVERSATIONS: MockConversation[] = [
  {
    conversation_id: "conv-auth-hardening-01",
    worker_count: 2,
    active_count: 1,
    pending_permissions: 0,
    worker_names: ["auth-auditor", "ui-polisher"],
    last_activity_at: isoOffset(12),
  },
  {
    conversation_id: "conv-db-migration-02",
    worker_count: 3,
    active_count: 1,
    pending_permissions: 1,
    worker_names: ["db-migrator", "ci-fixer", "doc-sync"],
    last_activity_at: isoOffset(185),
  },
];

export const SOLE_CONVERSATION: MockConversation[] = [
  {
    conversation_id: "conv-sole-99",
    worker_count: 1,
    active_count: 0,
    pending_permissions: 0,
    worker_names: ["auth-auditor"],
    last_activity_at: isoOffset(4),
  },
];

export const DEFAULT_HOST_CAPABILITIES = {
  serverTools: {},
  message: {},
  updateModelContext: {},
};

export const THEME_PRESETS = {
  defaultDark: { theme: "dark" as const },
  defaultLight: { theme: "light" as const },
  strongDark: {
    theme: "dark" as const,
    strongContrast: true,
    "com.google.antigravity/theme": { strongContrast: true },
  },
  tokyoNight: {
    theme: "dark" as const,
    "com.google.antigravity/theme": { preset: "Tokyo Night" },
  },
  solarizedLight: {
    theme: "light" as const,
    "com.google.antigravity/theme": { preset: "Solarized Light" },
  },
};

export function makePollPayload(overrides: Partial<MockPollPayload> = {}): MockPollPayload {
  return {
    conversation_id: "conv-test-1",
    workers: [],
    active_worker_id: null,
    events: [],
    pending_permissions: [],
    next_seq: 0,
    main_messages: [],
    ...overrides,
  };
}
