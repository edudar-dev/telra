# Tether Workers Session Scoping

Tether workers are scoped to the main agent conversation that spawned them.

- When calling any `tether_workers` MCP tool (`spawn_worker`, `list_workers`, `follow_up_worker`, `get_worker_result`, or `open_workers_pane`), pass `conversation_id` set to the current `Conversation ID` from `<user_information>`.
- When using `worker-ctl` in the terminal, it automatically scopes to `ANTIGRAVITY_CONVERSATION_ID` (override with `--conversation-id <id>` or `--all`).
