# Telra — Repository Guidelines

For agents working on this repository. `rules/AGENTS.md` is different: it ships in the plugin
and instructs end users' Antigravity sessions.

## Layout

- `src/daemon.ts`, `src/daemon/`, `src/workers/`, `src/acp/`: worker daemon, session
  lifecycle, persistence and the `agy acp` stdio client.
- `src/mcp-server.ts`, `src/mcp/`: stateless stdio MCP proxy (`telra_workers` tools, app-only
  sidebar tools, `ui://telra/sidebar.html`).
- `src/bus/`: per-worker loopback HTTP MCP server (`telra_bus`) and `@name` handoffs.
- `src/worker-ctl.ts`, `bin/`: `telra-ctl` CLI and cross-platform launchers.
- `src/hook.ts`, `hooks.json`: `PreToolUse` hook that injects `conversation_id`.
- `src/sidebar-html.ts`, `ui/`: SEP-1865 `aux_pane` sidebar, assembled into one document.
- `rules/`, `skills/`, `plugin.json`, `mcp_config.json`: other shipped plugin files.
- `test/`: tests by subsystem; mock agent in `test/helpers/mock-acp-server.ts`; Playwright
  behavior and visual tests in `test/e2e/`.
- `scripts/`: static checks, demo seeding, release packaging, screenshots.
- `site/`: `telra.edudar.dev` Cloudflare Worker; see `docs/website.md`.

## Hard constraints

- **No runtime dependencies**: `package.json` must have no `dependencies`.
- **Node runs the TypeScript directly** (`^22.18.0 || >=23.6.0`): no enums, namespaces or
  parameter properties. Use `import type` for types and `node:` for built-ins. Relative
  imports end in `.ts`: `.js` passes typecheck and lint but fails at run time.
- **No `bash`** in `hooks.json`, `mcp_config.json` or `bin/`. Unix launchers need
  `#!/usr/bin/env node`, LF and `+x`; keep `.cmd` wrappers in sync.
- **Self-contained sidebar**: `ui/` has no bundler or dependencies, and each assembled
  `<script>` must parse with `new Function`. To see `ui/` edits in Antigravity, restart
  `telra_workers`; it snapshots the assets at startup.
- **One version** across `package.json`, `package-lock.json`, `plugin.json` and
  `.codex-plugin/plugin.json`.

## Protocol and security invariants

Preserve these unless the task explicitly changes the contract:

- **Config order**: `session/set_config_option` applies `model`, then `thought_level`, then
  `mode`. Unsupported effort is a warning, not an error.
- **Turn tracking**: `inFlightPrompts` is ref-counted; a worker is `idle` only at `0`.
- **Permission race**: while a permission request is open, `steer_worker` rejects with
  `PERMISSION_PENDING`; only `deny_pending_and_steer: true` denies the requests, then steers.
- **Closed workers**: closing cancels active turns and open permissions and removes the worker
  from the sidebar; later steer, follow-up and config calls fail with `WORKER_CLOSED`.
- **Worker privileges**: a worker cannot spawn, follow up on or message a worker in a more
  permissive mode (`plan < default < accept-edits < auto < always-proceed`), spawn outside
  its own `cwd` (symlinks resolved), or control workers that are not its descendants.
- **Isolation**: strip `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_LS_ADDRESS` and
  `ANTIGRAVITY_CONVERSATION_ID` from the `agy acp` environment. Keep runtime and state
  directories owner-verified and `0700`, and their files `0600`.
- **MCP results**: expose app-only tools only to clients that declare
  `io.modelcontextprotocol/ui`. A failed call to a tool with an `outputSchema` returns JSON
  text only, never `structuredContent`.

## Verification

Run what matches the change; docs-only edits need none.

```bash
npm run format:check
npm run lint
npm run typecheck
npm run check:version
node scripts/checks/check-manifests.ts   # dependencies, manifests, sidebar scripts
node scripts/checks/check-launchers.ts   # bash, shebang, LF, +x
npm test
```

- **`ui/`**: `npm run test:e2e`. Prefer Playwright assertions to CSS/HTML string checks. Run
  `test:e2e:update` only for an intended visual change, then `screenshots:readme` and
  `screenshots:site` if their images are affected. Biome does not cover `ui/` or `site/`.
- **`site/`**: `node --test site/worker.test.mjs`, and `npx playwright test site` if the
  sidebar demo is affected.
- **Manifests or plugin structure**: `npm run validate`, if `agy` is installed.

### Real agents

Do not spawn real `agy acp` workers when the mock agent or Playwright can cover the change.
If only a real one will do (a live protocol quirk, host-specific integration):

- use the cheapest model and lowest `thought_level`;
- keep the prompt minimal and single-turn, with a short timeout;
- set temporary `TELRA_RUNTIME_DIR` and `TELRA_STATE_DIR`, then close the workers and stop
  that daemon.

Never point an ad-hoc run at the user's live daemon: the default runtime directory
(`telra-<uid>` in the system temporary folder) or `~/.telra`. To run one test file, keep the
preload that `npm test` uses:
`node --import ./test/helpers/clear-state-dir.ts --test <file>`.
