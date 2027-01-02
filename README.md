# `telra`

An Antigravity Desktop App MCP App plugin that lets the main agent spawn isolated
`agy acp` worker sessions with exact `model`, `thought_level` (effort), and `mode`
settings, while giving you a single persistent **Telra** `aux_pane` sidebar to monitor
output, approve permissions, and steer running workers mid-turn with zero main-agent
token burn.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/sidebar-dark.png">
  <img alt="Telra sidebar showing active worker tabs, a user prompt, an expanded thought block, a completed tool call, a diff, an applied mid-turn steer, assistant findings, a delivered peer message, and the prompt composer" src="docs/images/sidebar-light.png" width="440">
</picture>

## Why Telra?

Subagent support across today's agent harness apps is uneven, and none of them get it
quite right:

- **Codex** names its subagents and draws a clear visual line between subagents and
  background commands, but the subagents aren't interactive: steering one has to go
  through the main session, burning tokens there.
- **Claude** handles interoperability better, with the option to message an agent, but
  visually you can't tell a background command run apart from a subagent.
- **Antigravity** doesn't have a good subagent concept at all. It has a swarm option,
  which serves a similar but different purpose: interchangeable in some contexts, and
  the wrong tool in many others.

That's how Telra was born (originally meant to be called *Tether*, before that name
turned out to be overcrowded). It targets Antigravity's lack of built-in subagent
support, something that really ought to be native (shouldn't be that hard with AI,
right?). It came out of my own workflows and the lack of visibility into what delegated
work is actually doing.

With Telra, your main session can start a subagent for a task with a different model and
effort level, while staying tethered to the main chat. A subagent can spawn its own
subagents and pass messages across to peers or back to main. All of it is right there in
a sidebar UI similar to the swarm plugin, if that fits your workflow.

## Features

- **Exact per-worker configuration:** Applies `model` -> `thought_level` -> `mode`
  (`default`, `accept-edits`, `auto`, `always-proceed` / Turbo, `plan`) in strict order
  at spawn time or live from the sidebar.
- **Interactive Telra sidebar:** Matches Antigravity's theme and active preset accent,
  displays live streaming output (thoughts, chunks, tool calls, diffs), collapses large
  prompts until clicked, shows context-usage indicators, inline permission cards, mid-turn
  steering and interruption, per-tab close buttons (hiding closed workers), and a quiet
  waiting state with an explicit fallback conversation picker when opened unscoped. Pointing
  at a prompt or response shows its age and a button that copies its raw text; the latest
  response's stays visible.
- **About dialog:** The info button shows the version and build, connection and daemon
  health, and version mismatches. **Copy diagnostics** puts a redacted summary on the
  clipboard for bug reports.
- **Permission notifications:** When a worker starts waiting for approval, the daemon
  posts an OS notification with the worker's name and the request's title, whether or not
  the sidebar is open. See [Permission notifications](#permission-notifications).
- **Conversation-scoped isolation:** Workers and `main` inbox messages are strictly
  scoped to the spawning `conversation_id`, automatically injected by the `PreToolUse`
  hook (`hooks.json` -> `src/hook.ts`) and documented in `rules/AGENTS.md`.
- **`/telra` skill:** A bundled slash command (`skills/telra/SKILL.md`) that has the main
  agent split a task into worker briefs, spawn them, wait with `telra-ctl wait`, verify
  their results and close them. Type `/telra <task>`.
- **Peer-to-peer messaging and `@name` auto-handoffs:** Each worker receives a loopback
  `telra_bus` MCP server exposing `post_message(recipient, body)` by `worker_id`,
  case-insensitive worker `name` (with or without `@`), or `"main"`. Mentioning `@<name>`
  in a completed turn automatically hands off to that peer (or queues the message if the
  target is busy or waiting on permissions), bounded by a hop limit (default `10`).
- **Quiet CLI waiter (`bin/telra-ctl`):** Blocks on `telra-ctl wait` (`--any`,
  `--until-message`, or `--all-idle`) until the target condition is met, a watched
  worker errors, or a worker sends a message to `"main"`, returning compact JSON
  (exit `124` on timeout). A queued message that one wait has returned is not returned
  again by later waits. With `--all-idle --ids`, the open descendants of those workers
  (their children, their children and so on) are watched too: they must also be idle,
  and an error in one of them ends the wait. Their messages to `"main"` do not.

## Trusting a worker

When `agy` offers only a one-time approval, `allow_worker` approves the request and
repeats of it on that worker, without switching its mode. The sidebar offers it as "Yes,
always allow for this worker".

- A shell command is trusted as the exact line, in the same directory. The card shows it
  in an editable field: with its trailing words removed (`rule_command`), every command
  starting with what is left is approved. A command approved that way must be free of the
  characters below even inside quotes, since shells disagree on where quotes end.
- Compound or expanding commands (pipes, `&&`, `;`, redirects, subshells, `$`,
  backslashes, line breaks), ones starting with `NAME=value` and ones that ask to leave
  the sandbox cannot be trusted.
- An MCP tool is trusted by server and tool name, whatever its arguments.

The daemon keeps these rules in memory only. Child workers do not inherit them, and they
are forgotten when the worker closes, when it switches to a stricter mode and when the
daemon restarts. Each automatic approval is recorded in the worker's stream.

## Permission notifications

The daemon notifies you once when a worker enters `needs_permission`; further requests
queued behind the first are not announced. The title, which can include a shell command,
may therefore show on a lock screen. Focus and Do Not Disturb are the system's to apply.
Clicking the notification does not open Antigravity; answer the request in the sidebar.

| System | Sent with | If nothing appears |
|---|---|---|
| macOS | `osascript` | Allow notifications from **Script Editor** in System Settings |
| Linux | `notify-send` | Install it (often the `libnotify-bin` or `libnotify` package) |
| Windows | a toast from Windows PowerShell | Allow notifications from Windows PowerShell |

Set `TELRA_NOTIFICATIONS=0` in the daemon's environment to turn them off; it takes effect
with the next daemon. A notifier that fails is logged to the daemon's log.

Antigravity's chat list shows no Telra indicator. Telra knows of no documented way for a
plugin to mark a conversation, so watch for the notification or the sidebar.

## Screenshots

<p>
  <img alt="Inline permission card showing numbered approval choices with Skip and Submit buttons for a pending shell command alongside multiple worker tabs" src="docs/images/permission-card.png" width="280">
  <img alt="Model picker popover with the side-by-side Thinking effort flyout open" src="docs/images/model-popover.png" width="280">
  <img alt="About Telra dialog showing build version, connection health, daemon diagnostics, and Copy diagnostics" src="docs/images/about-dialog.png" width="280">
</p>

Inline permission request, model and thinking-effort picker, and the About dialog.

Each worker's pickers use the names and choices its agent reports for that session. If the
agent omits the current model from its choices, the sidebar displays the model ID.

## Architecture

1. **Local Worker Daemon (`src/daemon.ts`):** Auto-started on demand, listening on a
   per-user Unix domain socket (`0600` runtime file at `/tmp/telra-<uid>/runtime.json`, in a
   directory that is refused if another user owns it;
   on Windows, uses `%TEMP%\telra-<user>\runtime.json` with user/SYSTEM/Administrators
   ACLs and a `127.0.0.1` loopback port with an ephemeral Bearer token; also falls back
   to `127.0.0.1` + Bearer token when `TELRA_TRANSPORT=tcp` or socket paths exceed 100
   bytes). Owns the warm `agy acp --sandbox` process (set
   `TELRA_PROCESS_PER_SESSION=1` or pass `--process-per-session` for crash isolation),
   the loopback HTTP MCP bus (`src/bus/loopback-mcp.ts`), and append-only worker event logs.
   The worker profile (`src/acp/agent-profile.ts`) defines how to launch, configure and
   steer the agent, where to find its roles and how to recognize its permission requests.
   It exits by itself, stopping `agy acp`, once it has been idle for 30 minutes (see
   `TELRA_IDLE_TIMEOUT_MS`), and the next call starts a new one. Idle means no running
   turn, no open permission request, no message to `main` still undelivered, and no
   request, including a `telra-ctl wait` in progress. Idle workers stay open: they are
   saved and come back with the next daemon (see Restarts below), and while saving fails
   any open worker keeps the daemon running. An open sidebar polls, so it keeps the
   daemon running too. What the daemon still holds of closed workers goes with it.
   `agy acp` gets the daemon's environment without
   `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_LS_ADDRESS` and
   `ANTIGRAVITY_CONVERSATION_ID`, which describe the app and conversation that started
   the daemon. `agy acp` sets an address and token of its own for a worker's commands, so
   `telra-ctl` and the hook pass neither to the daemon when a worker started them. A
   process that a worker detaches from that process tree is not recognized.
2. **Thin Stdio MCP Server (`src/mcp-server.ts`):** Stateless JSON-RPC 2.0 proxy over the
   daemon socket exposing model-visible orchestration tools, app-only
   (`_meta.ui.visibility: ["app"]`) sidebar tools, and the `ui://telra/sidebar.html`
   resource. It serves both MCP revision 2026-07-28, where each request names its version
   and capabilities, and earlier revisions that start with `initialize`. It offers and
   accepts the app-only tools only when the client declares the
   `io.modelcontextprotocol/ui` extension (in that request, or in `initialize`), so hosts
   that ignore visibility do not hand them to the model. A server started under the
   daemon's `agy acp`, which is what a worker starts when it loads the plugin, serves no
   tools or resources: workers have `telra_bus`. This limits MCP clients only; a process
   running as your user can still read the daemon's runtime file and call it directly.
3. **Conversation-Scoping Hook & Rule (`hooks.json`, `src/hook.ts`, `rules/AGENTS.md`):**
   Injects the active Antigravity `conversation_id` into `telra_workers` tool calls so
   workers stay isolated per conversation.
4. **`aux_pane` UI (`ui/`):** MCP App (`SEP-1865`) served as one self-contained
   HTML/CSS/JS document, which `src/sidebar-html.ts` assembles from `ui/template.html`,
   `ui/styles/` and `ui/scripts/`. It is mounted with `type: "aux_pane"`,
   `title: "Telra"`, `tabKey: "resourceUri"`, `hideFloatingComposer: true`, and uses a
   single deduplicated polling loop (400ms active / 1500ms idle) with at most one
   `poll_events` call in flight. After repeated failures it backs off (1s, doubling to a
   30s cap) and also retries on focus, visibility regain and host context changes.
   On `ui/resource-teardown` it stops polling and timers before replying; it answers
   other unknown host requests with `-32601` and ignores unknown notifications.
5. **Thin CLI Waiter (`bin/telra-ctl`):** Connects to the daemon socket for `wait`,
   `list`, `close`, `status`, and `stop-daemon`, auto-scoping to
   `ANTIGRAVITY_CONVERSATION_ID` (override with `--conversation-id <id>` or `--all`).

## Tools

`worker_id` comes from `spawn_worker` or `list_workers`. Parameters marked `?` are
optional.

Every tool carries MCP annotations. Only `list_workers`, `get_worker_result` and
`wait_for_workers` are read-only; `poll_events` remembers the worker it last fetched.
Tools that hand a prompt or an approval to an agent are marked destructive and open-world.
The model-visible and worker-visible tools also publish an `outputSchema` for their
successful results.
A failed call to one of them reports its error as JSON text only, since clients check any
`structuredContent` against the schema.

### Model-visible (`telra_workers`)

The main agent's tools. Each is scoped to a `conversation_id`, which the `PreToolUse`
hook injects. When the host names the calling conversation in a call's `_meta`
(`antigravity.google/conversation_id`), that wins over the argument;
`antigravity.google/root_conversation_id` is not used.

The Codex plugin in this checkout uses `_meta.threadId` for both model and sidebar calls.
It requires that ID on every call. The plugin registers a Telra side panel entry for the
current thread. Its pane tool embeds monochrome icons for light and dark themes so Codex
can display them offline. The plugin listing keeps the colored logo.
A new chat has a temporary ID until its first message. The sidebar falls
back to `list_workers` when Codex omits the UI extension required by `poll_events`.
The Codex sidebar uses host theme variables when supplied and falls back to system fonts
and a neutral light or dark palette. It follows theme changes while the tab is open.
Codex workers require the `codex` CLI and `codex-acp` from `@agentclientprotocol/codex-acp@2.18.0` on
the desktop app's PATH. Sign in with `codex login`. The adapter runs the installed CLI with
plugins and native subagents disabled and receives each worker's own bus over ACP. Codex requires
a prompt and defaults to `read-only`. Its presets in increasing order of access are
`read-only`, `workspace-write`, `agent` and `agent-full-access`. Unknown presets rank as read-only.
The plugin starts its daemon and checks Codex login in a private `workspace` under the
runtime directory so replacing the plugin cache leaves a valid working directory. Workers
use that workspace by default. Pass the project's absolute path as `cwd` to work there.

- **`spawn_worker`** (`prompt`, `agent?`, `name?`, `cwd?`, `model?`, `thought_level?`,
  `mode?`): starts a worker and returns its `worker_id`, `name`, `session_id`, `status`
  and `warnings` without waiting for the turn to finish. `agent` prepends a role file to the
  prompt. A `name` already used by an open worker gets a `-2`, `-3` suffix. `model`,
  `thought_level` and `mode` apply in that order. In Antigravity, `mode` defaults to
  `auto` and omitting `prompt` only shows the pane and lists workers.
- **`follow_up_worker`** (`worker_id`, `prompt`, `interrupt?`): sends another prompt
  without waiting for the reply. An idle worker starts a new turn and a running one is
  steered mid-turn, which fails while a permission request is open. With
  `interrupt: true`, open permission requests and the current turn are cancelled before
  the prompt is sent, and the call waits up to 5s by default for that turn to settle.
- **`list_workers`**: compact summaries of the conversation's workers, including closed
  ones: name, status, model, effort, mode, parent, depth and pending permission count.
- **`get_worker_result`** (`worker_id`, `tail_lines?`, `all_turns?`): the worker's
  latest turn assistant text (in-progress text while running, or all turns joined with
  blank lines when `all_turns` is `true`; `tail_lines` keeps only the end), status,
  modified files, tool call summary, warnings, error and its pending messages to `main`.
  A result over 256 KiB is cut, with a `... [truncated ...]` marker.
- **`close_worker`** (`worker_id`): cancels any active turn and open permission requests,
  closes the worker and hides it from the sidebar. Its event log is dropped;
  `get_worker_result` still returns the end of its latest answer (up to 32 KiB) and its
  last 100 tool calls and modified files. The daemon keeps the 100 most recently closed
  workers, until it exits.
- **`open_workers_pane`**: opens or focuses the **Telra** sidebar without spawning.

### App-only (sidebar UI)

Called by the sidebar and hidden from the main agent. Clients without MCP Apps support
are not offered them.

- **`poll_events`**: fetches worker summaries, new events for the selected worker,
  pending permissions and messages to `main`. Events and messages come in pages that keep
  the result under 256 KiB. A message over 32 KiB is cut with a `... [truncated N bytes]`
  marker, and the cut part is gone once the message is acknowledged.
- **`steer_worker`**: sends a prompt into the running turn, optionally denying open
  permission requests first.
- **`interrupt_worker`**: cancels the current turn and optionally sends a replacement
  prompt.
- **`resolve_permission`**: allows, denies or cancels a pending permission request. With
  `allow_worker` it also trusts the worker with that shell command or MCP tool until the
  worker closes. See [Trusting a worker](#trusting-a-worker).
- **`set_worker_config`**: changes a worker's model, effort and mode.
- **`ack_main_messages`**: removes messages to `main` once the sidebar has delivered them.

### Worker-visible (`telra_bus` loopback MCP)

Each worker's tools. They act within the worker's own conversation and take no
`conversation_id`.
Like `telra_workers`, the server answers both MCP revision 2026-07-28 and earlier
revisions that start with `initialize`.

Calls to these tools never wait for permission, in any mode: Telra allows each one once
and records it in the worker's events, and the limits below still apply. Each worker's
session knows the server by a name of its own, `telra_bus_<random>`, and only calls to
that name are allowed this way. Other MCP tools and shell commands ask as usual.

- **`post_message`** (`recipient`, `body`): messages another worker, by `worker_id` or
  name (with or without `@`), or `"main"`. A busy peer, or one waiting on a permission,
  gets the message queued. See [Waking the main chat](#protocol-invariants).
- **`spawn_worker`**: starts a child worker. Unlike on `telra_workers`, `prompt` is
  required, `cwd` and `mode` default to the caller's, and nesting stops at depth `2` by
  default.
- **`follow_up_worker`**, **`close_worker`**: as above, within the limits below.
- **`get_worker_result`**, **`list_workers`**: as above.
- **`wait_for_workers`** (`mode?`, `worker_ids?`, `timeout_seconds?`): blocks until
  workers the caller spawned, directly or indirectly, settle, so a coordinator needs no
  shell command and no permission. `worker_ids` narrows the wait to some of them. With
  `mode` `any` (the default) it returns once one is idle, including one that already was;
  with `all_idle`, once they and their descendants are all idle. Either returns early if
  one has an error. It returns `reason` (`settled`, `worker_error`, `no_workers`,
  `cancelled` or `timeout`), the `worker_id` that ended the wait if one did, and compact
  summaries of the watched workers. `timeout_seconds` is 60 by default and at most 600.
  The wait ends when the caller is interrupted or closed, and leaves messages to `main`
  for the main chat. Messages to the caller arrive after its turn ends.

#### Worker limits

So that a restricted worker cannot act through a less restricted one, `telra_bus` and
`@name` handoffs enforce these rules. The main agent and the sidebar are not limited.

- A child's `cwd` is its parent's or a directory below it, with symlinks followed.
- A child's `mode` is not more permissive than its parent's. In Antigravity, from least to most
  permissive: `plan`, `default`, `accept-edits`, `auto`, `always-proceed`.
- A worker follows up on, waits for and closes only its descendants: its children, their
  children and so on. It cannot follow up on one that has since been given a more permissive mode.
- A worker cannot message a worker in a more permissive mode, and a queued message is
  dropped if its recipient becomes more permissive before delivery. When the turn of such
  a restricted child ends, on its own or with an error, Telra tells its parent to read
  `get_worker_result`. The notice carries none of the child's text.

These rules limit what travels through Telra, not what a worker's own tools reach, and
`cwd` is not a sandbox. A worker's result and its messages to `main` are still text from
that worker: whoever reads them should not treat them as instructions.

## Install, Upgrade, Uninstall

Requires Node.js `^22.18.0 || >=23.6.0` (native TypeScript execution; zero runtime
dependencies) and Antigravity's `agy` CLI. Windows support is not yet tested end-to-end
in Antigravity Desktop.

### Install

From the latest release, add this address as a marketplace in Antigravity's plugin
manager, then install **telra** from it (`agy plugin install telra@telra`):

```text
https://github.com/edudar-dev/telra/releases/latest/download/marketplace.json
```

Or install straight from GitHub. This takes the current `main` branch, which may be ahead
of the latest release. Such a build reports its version as `<version>-dev`:

```bash
agy plugin install https://github.com/edudar-dev/telra
```

To allow a single `telra-ctl` command prefix, put it on `PATH`:

macOS / Linux:

```bash
mkdir -p ~/.local/bin && ln -sf ~/.gemini/config/plugins/telra/bin/telra-ctl ~/.local/bin/telra-ctl
```

Windows (PowerShell):

```powershell
$bin = "$env:USERPROFILE\.gemini\config\plugins\telra\bin"
[Environment]::SetEnvironmentVariable("Path", "$([Environment]::GetEnvironmentVariable('Path', 'User'));$bin", "User")
```

### Upgrade

Run the `agy plugin install` command you installed with again; it replaces the installed
copy. The next tool call from a Telra MCP server started after that replaces the old
background daemon if it is idle: no running turn, no open permission request, no message
to `main` still undelivered, and no request in progress. Open workers come back with the
new daemon. A server already running keeps using the daemon that matches it. Only a daemon
started from the same folder whose version or build ID differs is replaced; uncommitted
edits to a linked checkout change neither. A busy daemon, and one from v0.1.0 or earlier,
keeps running the old code until it exits when idle. To switch to the new one right away,
stop it. This interrupts running turns; the workers come back with the next daemon, if both
builds save them.

macOS / Linux:

```bash
~/.gemini/config/plugins/telra/bin/telra-ctl stop-daemon
```

Windows (PowerShell):

```powershell
& "$env:USERPROFILE\.gemini\config\plugins\telra\bin\telra-ctl.cmd" stop-daemon
```

### Uninstall

macOS / Linux:

```bash
~/.gemini/config/plugins/telra/bin/telra-ctl stop-daemon
agy plugin uninstall telra
rm -f ~/.local/bin/telra-ctl
```

Windows (PowerShell):

```powershell
& "$env:USERPROFILE\.gemini\config\plugins\telra\bin\telra-ctl.cmd" stop-daemon
agy plugin uninstall telra
```

Saved workers, with their prompts, answers and tool output, stay in `~/.telra` (on
Windows `%USERPROFILE%\.telra`), or in `TELRA_STATE_DIR` if you set it. Delete that folder
to remove them.

## Working on the plugin

Link your checkout as the installed plugin. Uninstall a release first (see above), or the
link is created inside its directory:

```bash
ln -s "$(pwd)" ~/.gemini/config/plugins/telra
```

To reload after edits:

- Toggle **Telra** in Antigravity **MCP Servers** settings, or restart just the
  `telra_workers` server (including after UI-only edits under `ui/`, since the server
  snapshots sidebar assets at startup to avoid version skew across updates).

Releases are described in [docs/releasing.md](docs/releasing.md), and the
<https://telra.edudar.dev> website in [docs/website.md](docs/website.md).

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

# Regenerate README screenshots in docs/images/ from the Playwright demo fixtures
npm run screenshots:readme

# Type-check, lint, and check formatting
npm run typecheck
npm run lint
npm run format:check

# Validate plugin manifest and files strictly (requires local agy CLI)
npm run validate

# Check versions agree, and build the release assets from HEAD into dist/
npm run check:version
npm run build:release
```

Tests live in folders under `test/`, grouped by subject, with shared code in
`test/helpers/` and the Playwright suite in `test/e2e/`. `npm test` runs every
`*.test.ts` below `test/`.

CodeQL (`.github/workflows/codeql.yml`) scans the `actions` and `javascript-typescript`
code on `main` daily when it has moved, and on manual dispatch
(`gh workflow run codeql.yml --ref main`), with the `security-extended` queries. Pull
requests are not scanned. Dependabot proposes Actions and npm updates weekly.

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
- **Waking the main chat:** A worker reaches `main` with `post_message("main", ...)` or
  by writing `@main` in its response. Prefer `post_message` for handoffs and blockers: it
  sends just the given body, while `@main` sends the whole response and is ignored inside
  fenced code blocks and inline backticks. A running `telra-ctl wait` that watches the
  sender returns the message (`reason: "main_message"`).
- **Sidebar forwarding:** While no `telra-ctl wait` consumes a message to `main`
  (`delivered_to_waiter` is absent), for example after the main chat has ended its turn
  and you steer a worker, the mounted Telra sidebar forwards it to the host via SEP-1865
  `ui/message` (only when `hostCapabilities.message` is truthy and
  `state.scopeSource === "host"` matches the owning `conversation_id`), then acknowledges
  it with `ack_main_messages` so it is delivered at most once. If `ui/message` fails or
  the sidebar is unmounted/incapable, the message remains preserved in `main_inbox` (with
  a 15s retry backoff on RPC failures).

- **Restarts:** Open workers, their history and unread messages to `main` are saved and
  come back with the next daemon. A turn that was running is not resumed: the worker comes
  back idle and marked interrupted, and an open permission request is cancelled. The
  agent session is resumed on the worker's next follow-up. "Allow for this worker"
  approvals are not saved, so the worker asks again. Closing a worker, or archiving or
  deleting its conversation, removes what was saved. If `agy acp` exits while the
  daemon keeps running, a turn in flight ends in error, and each open worker's session is
  resumed the same way.

## Environment Variables

- `TELRA_IDLE_TIMEOUT_MS`: How long the daemon must be idle before it exits (defaults to
  `1800000`, 30 minutes; set `0` to disable). It takes effect when a daemon starts.
- `TELRA_NOTIFICATIONS=0`: Turn off [permission notifications](#permission-notifications).
  It takes effect when a daemon starts.
- `TELRA_PROCESS_PER_SESSION=1`: Run a separate `agy acp` process per worker session for
  crash isolation.
- `TELRA_TRANSPORT=tcp`: Force `127.0.0.1` loopback HTTP instead of a Unix domain
  socket.
- `TELRA_HOST`: The plugin selects its host. Each host runs its own daemon and keeps its
  own saved workers. `telra-ctl` accepts `--host antigravity` or `--host codex` before
  or after the command, overriding the environment. The default is `antigravity`.

  | Host | Runtime (macOS/Linux) | Runtime (Windows) | Saved workers |
  | --- | --- | --- | --- |
  | Antigravity | `$TMPDIR/telra-<uid>` | `%TEMP%\telra-<user>` | `~/.telra` |
  | Codex | `$TMPDIR/telra-<uid>-codex` | `%TEMP%\telra-<user>-codex` | `~/.telra-codex` |

  The temporary folder defaults to `/tmp` on macOS/Linux. On Windows, `~` means
  `%USERPROFILE%`. Use distinct override paths for each host. Telra refuses to connect
  if an override points to a running daemon for another host.
- `TELRA_RUNTIME_DIR`: Override the runtime directory. Telra
  refuses a directory another user owns, and a `runtime.json` in it that another user
  owns or that is not a regular file; on Windows, owners are checked only outside your
  user profile. There it also replaces the directory's access list so that only you,
  SYSTEM and Administrators have access, and refuses a link outside your user profile.
- `TELRA_STATE_DIR`: Override where workers are saved, in files only you can read. It
  holds their prompts, answers and tool output. With a custom runtime directory, state
  defaults to its `state/` subfolder.
- `TELRA_SIDEBAR_HTML`: Override the sidebar source with a directory laid out like
  `ui/` or a single HTML file (defaults to the bundled `ui/`).
- `TELRA_AGENTS_DIR`: Override the directory containing `<agent>.md` role files
  for `spawn_worker({ agent })` (defaults to `~/.gemini/config/agents`).
- `TELRA_MAX_SPAWN_DEPTH`: Maximum nested child-worker spawn depth allowed via
  `telra_bus` (defaults to `2`).
- `TELRA_MAX_AUTO_MENTION_HOPS`: Maximum `@name` auto-handoff hops before stopping
  (defaults to `10`).
- `TELRA_ARCHIVE_POLL_MS`: Interval in milliseconds for polling Antigravity
  `ConversationService/GetConversation` to automatically close and remove sub-agents
  when their conversation is archived (defaults to `5000`; set `0` to disable).
- `TELRA_BUILD_ID`, `TELRA_BUILD_DATE`: Override the build identifier and date shown in
  the About dialog. By default they come from the release archive's stamp or the plugin's
  own git checkout, or `dev` and the start time without either.
- `AGY_ACP_BIN`: Override the `agy` binary path.
- `TELRA_DEBUG=1`: Forward `agy acp` stderr lines to daemon stderr.
