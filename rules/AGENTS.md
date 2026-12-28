# Tether Workers Session Scoping

Tether workers are scoped to the main agent conversation that spawned them.

- When calling any `tether_workers` MCP tool (`spawn_worker`, `list_workers`, `follow_up_worker`, `get_worker_result`, `close_worker`, or `open_workers_pane`), pass `conversation_id` set to the current `Conversation ID` from `<user_information>`.
- After spawning the first worker(s) in a conversation with `spawn_worker`, also call `open_workers_pane` with `conversation_id` so an already-open **Tether** side pane immediately binds to this conversation and shows the new workers.
- When using `worker-ctl` in the terminal, it automatically scopes to `ANTIGRAVITY_CONVERSATION_ID` (override with `--conversation-id <id>` or `--all`).
