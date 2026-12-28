# `tether`

An Antigravity Desktop App MCP App plugin that lets the main agent spawn isolated `agy acp` worker sessions with exact `model`, `thought_level` (effort), and `mode` settings, while giving you a single persistent `aux_pane` sidebar to monitor output, approve permissions, and steer running workers mid-turn directly with zero main-agent token burn.

## Architecture

1. **Local Worker Daemon (`src/daemon.ts`)**: Auto-started on demand, listening on a per-user Unix domain socket (`0600` runtime file at `/tmp/tether-<uid>/runtime.json`; falls back to `127.0.0.1` + ephemeral Bearer token when `TETHER_TRANSPORT=tcp` or socket paths exceed 100 bytes). Owns the warm `agy acp --sandbox` process (set `TETHER_PROCESS_PER_SESSION=1` or pass `--process-per-session` for crash isolation), a loopback HTTP MCP bus for `post_message(recipient, body)`, and the append-only worker event logs.
2. **Thin Stdio MCP Server (`src/mcp-server.ts`)**: Stateless JSON-RPC 2.0 proxy over the daemon socket. Exposes model-visible orchestration tools, app-only (`_meta.ui.visibility: ["app"]`) sidebar tools, and the single-file `ui://tether/sidebar.html` resource.
3. **Single-File `aux_pane` UI (`ui/sidebar.html`)**: Self-contained HTML/CSS/JS MCP App (`SEP-1865`) mounted with `type: "aux_pane"`, `title: "Tether"`, `tabKey: "resourceUri"`, `hideFloatingComposer: true`. Uses a single deduplicated polling loop (400ms active / 1500ms idle) so at most 1 `poll_events` call is in flight at any time.
4. **Thin CLI Waiter (`bin/worker-ctl`)**: Connects to the same daemon socket and exposes `worker-ctl wait --any [--ids a,b] [--timeout SEC]`, exiting with compact JSON when any watched worker reaches `idle`, errors, or calls `post_message("main", ...)`.

## Install & Reload

```bash
# Link or copy into Antigravity's global plugins directory
ln -s "$(pwd)" ~/.gemini/config/plugins/tether

# Validate strictly
agy plugin validate --strict .
```

To reload the MCP server after edits:
- Toggle **Tether** in Antigravity **MCP Servers** settings, or restart just the `tether_workers` server.
- For UI-only edits to `ui/sidebar.html`, reopening the Tether pane picks up changes immediately without rebuilding (read via `TETHER_SIDEBAR_HTML`).

## Development & Verification

```bash
# Install devDependencies (TypeScript, @types/node, Biome; runtime stays zero-dependency)
npm ci

# Run unit & integration tests against the mock ACP stdio server (zero-dependency runtime)
npm test

# Install Chromium once and run Playwright E2E + visual regression tests
npx playwright install chromium
npm run test:e2e
# Update visual regression baselines intentionally
npm run test:e2e:update

# Type-check, lint, and check formatting
npm run typecheck
npm run lint
npm run format:check

# Validate plugin manifest and files strictly (requires local agy CLI)
npm run validate
```

## Protocol Invariants

- **Strict config ordering:** `session/set_config_option` is always applied `model` -> `thought_level` -> `mode`. Unsupported effort warnings are surfaced without crashing.
- **Ref-counted `inFlightPrompts`:** Concurrent `session/prompt` (`P2`) causes `agy acp` to resolve `P1` early with `end_turn`; the worker only transitions to `idle` when `inFlightPrompts === 0`.
- **Append-only indexed stream:** Monotonic `seq` per worker across chunks, tool calls, diffs, permission cards, `user_steer` markers, and status changes.
- **Synthetic `user_steer` markers:** Appends `{ type: "user_steer", status: "pending" }` immediately on steer, then flips to `applied` on the next incoming agent chunk or tool-call update.
- **Permission race guard (`-32603`):** Plain `steer_worker` rejects with `PERMISSION_PENDING` while any `session/request_permission` is open. `deny_pending_and_steer: true` resolves open permissions as denied first, then sends `P2`.
- **Loopback MCP messaging:** Optional `127.0.0.1` HTTP MCP server with per-worker Bearer tokens exposing `post_message(recipient, body)` for sibling workers and `main` inbox wakeups.
