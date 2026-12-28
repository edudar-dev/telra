# `tether`

An Antigravity Desktop App MCP App plugin that lets the main agent spawn isolated
`agy acp` worker sessions with exact `model`, `thought_level` (effort), and `mode`
settings, while giving you a single persistent **Tether** `aux_pane` sidebar to monitor
output, approve permissions, and steer running workers mid-turn with zero main-agent
token burn.

## Features

- **Exact per-worker configuration:** Applies `model` -> `thought_level` -> `mode`
  (`default`, `accept-edits`, `auto`, `always-proceed` / Turbo, `plan`) in strict order
  at spawn time or live from the sidebar.
- **Interactive Tether sidebar (`ui/sidebar.html`):** Matches Antigravity's theme and
  active preset accent, displays live streaming output (thoughts, chunks, tool calls,
  diffs), context-usage indicators, inline permission cards, mid-turn steering and
  interruption, per-tab close buttons (hiding closed workers), and a quiet waiting state
  with an explicit fallback conversation picker when opened unscoped.
- **Conversation-scoped isolation:** Workers and `main` inbox messages are strictly
  scoped to the spawning `conversation_id`, automatically injected by the `PreToolUse`
  hook (`hooks.json` -> `bin/tether-hook`) and documented in `rules/AGENTS.md`.
- **Peer-to-peer messaging and `@name` auto-handoffs:** Each worker receives a loopback
  `tether_bus` MCP server exposing `post_message(recipient, body)` by `worker_id`,
  case-insensitive worker `name` (with or without `@`), or `"main"`. Mentioning `@<name>`
  in a completed turn automatically hands off to that peer (or queues the message if the
  target is busy or waiting on permissions), bounded by a hop limit (default `10`).
- **Quiet CLI waiter (`bin/worker-ctl`):** Blocks on `worker-ctl wait` (`--any`,
  `--until-message`, or `--all-idle`) until the target condition is met, a watched
  worker errors, or a worker sends a message to `"main"`, returning compact JSON
  (exit `124` on timeout).

## Architecture

1. **Local Worker Daemon (`src/daemon.ts`):** Auto-started on demand, listening on a
   per-user Unix domain socket (`0600` runtime file at `/tmp/tether-<uid>/runtime.json`;
   falls back to `127.0.0.1` + ephemeral Bearer token when `TETHER_TRANSPORT=tcp` or
   socket paths exceed 100 bytes). Owns the warm `agy acp --sandbox` process (set
   `TETHER_PROCESS_PER_SESSION=1` or pass `--process-per-session` for crash isolation),
   the loopback HTTP MCP bus (`src/loopback-mcp.ts`), and append-only worker event logs.
2. **Thin Stdio MCP Server (`src/mcp-server.ts`):** Stateless JSON-RPC 2.0 proxy over the
   daemon socket exposing model-visible orchestration tools, app-only
   (`_meta.ui.visibility: ["app"]`) sidebar tools, and the `ui://tether/sidebar.html`
   resource.
3. **Conversation-Scoping Hook & Rule (`hooks.json`, `src/hook.ts`, `rules/AGENTS.md`):**
   Injects the active Antigravity `conversation_id` into `tether_workers` tool calls so
   workers stay isolated per conversation.
4. **Single-File `aux_pane` UI (`ui/sidebar.html`):** Self-contained HTML/CSS/JS MCP App
   (`SEP-1865`) mounted with `type: "aux_pane"`, `title: "Tether"`,
   `tabKey: "resourceUri"`, `hideFloatingComposer: true`. Uses a single deduplicated
   polling loop (400ms active / 1500ms idle) with at most one `poll_events` call in
   flight.
5. **Thin CLI Waiter (`bin/worker-ctl`):** Connects to the daemon socket for `wait`,
   `list`, `close`, `status`, and `stop-daemon`, auto-scoping to
   `ANTIGRAVITY_CONVERSATION_ID` (override with `--conversation-id <id>` or `--all`).

## Tools

- **Model-visible (`tether_workers`):** `spawn_worker`, `follow_up_worker`,
  `list_workers`, `get_worker_result`, `close_worker`, `open_workers_pane`.
- **App-only (sidebar UI):** `poll_events`, `steer_worker`, `interrupt_worker`,
  `resolve_permission`, `set_worker_config`, `ack_main_messages`.
- **Worker-visible (`tether_bus` loopback MCP):** `post_message`, `spawn_worker`,
  `follow_up_worker`, `get_worker_result`, `list_workers`, `close_worker`.

## Install & Reload

Requires Node.js `>=22.6.0` (native TypeScript execution; runtime has zero external
dependencies).

```bash
# Link or copy into Antigravity's global plugins directory
ln -s "$(pwd)" ~/.gemini/config/plugins/tether

# Optional: put worker-ctl on PATH so callers can allow a single `worker-ctl` prefix
mkdir -p ~/.local/bin && ln -sf "$(pwd)/bin/worker-ctl" ~/.local/bin/worker-ctl

# Validate strictly
agy plugin validate --strict .
```

To reload after edits:

- Toggle **Tether** in Antigravity **MCP Servers** settings, or restart just the
  `tether_workers` server.
- For UI-only edits to `ui/sidebar.html`, reopening the Tether pane picks up changes
  immediately without rebuilding (read via `TETHER_SIDEBAR_HTML`).

## Development & Verification

```bash
# Install devDependencies (TypeScript, @types/node, Biome, Playwright)
npm ci

# Run unit, integration, and theme tests against the mock ACP stdio server
npm test

# Install Chromium once and run Playwright E2E + visual regression tests
npx playwright install chromium
npm run test:e2e
# Update visual regression baselines intentionally
npm run test:e2e:update

# Seed demo workers for manual UI inspection
npm run demo:seed

# Type-check, lint, and check formatting
npm run typecheck
npm run lint
npm run format:check

# Validate plugin manifest and files strictly (requires local agy CLI)
npm run validate
```

## Protocol Invariants

- **Strict config ordering:** `session/set_config_option` is always applied
  `model` -> `thought_level` -> `mode`. Unsupported effort warnings are surfaced without
  crashing.
- **Ref-counted `inFlightPrompts`:** Concurrent `session/prompt` (`P2`) causes `agy acp`
  to resolve `P1` early with `end_turn`; the worker only transitions to `idle` when
  `inFlightPrompts === 0`.
- **Append-only indexed stream:** Monotonic `seq` per worker across chunks, thoughts,
  tool calls, diffs, permission cards, `user_steer` markers, peer messages, and status
  changes.
- **Synthetic `user_steer` markers:** Appends `{ type: "user_steer", status: "pending" }`
  immediately on steer, then flips to `applied` on the next incoming agent chunk or
  tool-call update.
- **Permission race guard (`-32603`):** Plain `steer_worker` rejects with
  `PERMISSION_PENDING` while any `session/request_permission` is open.
  `deny_pending_and_steer: true` resolves open permissions as denied first, then sends
  `P2`.
- **Closed-worker guard:** Closed workers cancel pending permissions and in-flight
  prompts, reject follow-up/steer/config operations with `WORKER_CLOSED`, and are hidden
  from the sidebar tab bar.
- **`@main` wake forwarding:** When a subagent sends a message to `main` (via
  `post_message("main", ...)` or `@main` auto-mention) while no `worker-ctl wait`
  consumes it (`delivered_to_waiter` is absent), the mounted Tether sidebar forwards it
  to the host via SEP-1865 `ui/message` (only when `hostCapabilities.message` is truthy
  and `state.scopeSource === "host"` matches the owning `conversation_id`), then
  acknowledges it with `ack_main_messages` so it is delivered at most once. If
  `ui/message` fails or the sidebar is unmounted/incapable, the message remains preserved
  in `main_inbox` (with a 15s retry backoff on RPC failures).

## Environment Variables

- `TETHER_PROCESS_PER_SESSION=1`: Run a separate `agy acp` process per worker session for
  crash isolation.
- `TETHER_TRANSPORT=tcp`: Force `127.0.0.1` loopback HTTP instead of a Unix domain
  socket.
- `TETHER_DATA_DIR`: Override the runtime/state directory (defaults to
  `/tmp/tether-<uid>`).
- `TETHER_SIDEBAR_HTML`: Override the path to `ui/sidebar.html`.
- `TETHER_AGENTS_DIR`: Override the directory containing `<agent>.md` role files
  for `spawn_worker({ agent })` (defaults to `~/.gemini/config/agents`).
- `TETHER_MAX_SPAWN_DEPTH`: Maximum nested child-worker spawn depth allowed via
  `tether_bus` (defaults to `2`).
- `TETHER_MAX_AUTO_MENTION_HOPS`: Maximum `@name` auto-handoff hops before stopping
  (defaults to `10`).
- `TETHER_ARCHIVE_POLL_MS`: Interval in milliseconds for polling Antigravity
  `ConversationService/GetConversation` to automatically close and remove sub-agents
  when their conversation is archived (defaults to `5000`; set `0` to disable).
- `AGY_ACP_BIN`: Override the `agy` binary path.
- `TETHER_DEBUG=1`: Forward `agy acp` stderr lines to daemon stderr.
