# Telra Workers Session Scoping

Telra workers are scoped to the main agent conversation that spawned them.

- When calling any `telra_workers` MCP tool (`spawn_worker`, `list_workers`, `follow_up_worker`, `get_worker_result`, `close_worker`, or `open_workers_pane`), pass `conversation_id` set to the current `Conversation ID` from `<user_information>`.
- After spawning the first worker(s) in a conversation with `spawn_worker`, also call `open_workers_pane` with `conversation_id` so an already-open **Telra** side pane immediately binds to this conversation and shows the new workers.
- When using `telra-ctl` in the terminal, it automatically scopes to `ANTIGRAVITY_CONVERSATION_ID` (override with `--conversation-id <id>` or `--all`).

## Handoffs, blockers and waiting

- In each top-level worker's prompt, ask it to send its final handoff and any blocker with
  `post_message(recipient="main", body=<receipt>)`, including after the user steers it in
  the Telra sidebar. Writing `@main` in the response, outside code blocks and inline
  backticks, is the fallback. Either one wakes a running `telra-ctl wait`; otherwise an
  open Telra sidebar forwards it to the main chat.
- When `telra-ctl wait` times out (exit `124`) while a watched worker or any of its
  descendants is `starting`, `running`, `steering` or `needs_permission`, wait again
  without comment.
