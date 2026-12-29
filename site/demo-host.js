// Plays Antigravity for the real sidebar: answers its messages with demo data, in this page only.
// build-demo.mjs puts `DEMO` (workers, events and permissions from the test fixtures) above this file.
(() => {
  const CONVERSATION = "conv-demo";
  const APPLY_DELAY_MS = 900;
  const TURN_DELAY_MS = 2400;
  // The sidebar loads this far before it scrolls into view.
  const LOAD_AHEAD = "600px";
  const DEMO_REPLY =
    "This demo has no agent behind it. In Antigravity, the worker would act on your message here.";
  const ALLOWED = { status: "completed", text: "The dry run applied both statements." };
  const STOPPED = {
    status: "cancelled",
    text: "Stopped before the dry run. The migration file is ready to review.",
  };
  // Deny and Skip end the same way here.
  const ANSWERS = { allow_once: ALLOWED, reject_once: STOPPED, cancel: STOPPED };
  // System fonts, so that the sidebar does not fetch its web fonts.
  const FONTS = {
    "--font-sans": 'system-ui, -apple-system, "Segoe UI", sans-serif',
    "--font-mono": "ui-monospace, Menlo, Consolas, monospace",
  };

  const pane = document.querySelector("#sidebar .pane");
  const reset = document.querySelector("#demo-reset");
  const darkQuery = matchMedia("(prefers-color-scheme: dark)");
  let frame;
  let workers;
  let run = 0;

  const theme = () => {
    const scheme = getComputedStyle(document.documentElement).colorScheme;
    if (scheme === "light" || scheme === "dark") return scheme;
    return darkQuery.matches ? "dark" : "light";
  };
  const hostContext = () => ({ theme: theme(), styles: { variables: FONTS } });
  const send = (message) => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*");

  const startWorkers = () => {
    const shift = Date.now() - DEMO.recordedAt;
    return structuredClone(DEMO.workers).map((worker) => ({
      ...worker,
      events: worker.events.map((event) => ({
        ...event,
        ts: new Date(Date.parse(event.ts) + shift).toISOString(),
      })),
    }));
  };
  const record = (worker, event) => {
    const seq = (worker.events.at(-1)?.seq ?? 0) + 1;
    worker.events.push({ seq, ts: new Date().toISOString(), ...event });
    return seq;
  };
  const later = (delay, action) => {
    const current = run;
    setTimeout(() => current === run && action(), delay);
  };

  const finishTurn = (worker, text) => {
    // A turn that ends after its worker was closed must not reopen it.
    if (worker.status === "closed") return;
    const open = new Set();
    for (const { type, tool_call_id: id, status } of worker.events) {
      if (type === "tool_call" && status === "in_progress") open.add(id);
      if (type === "tool_call_update" && status !== "in_progress") open.delete(id);
    }
    for (const id of open) {
      record(worker, { type: "tool_call_update", tool_call_id: id, status: "completed" });
    }
    record(worker, { type: "assistant_chunk", text });
    worker.status = "idle";
  };
  const answer = (worker, decision) => {
    const [permission] = worker.permissions.splice(0);
    if (!permission) return;
    const { status, text } = ANSWERS[decision] ?? STOPPED;
    record(worker, { type: "tool_call", ...permission, status });
    worker.status = "running";
    later(APPLY_DELAY_MS, () => finishTurn(worker, text));
  };
  const message = (worker, text, interrupt) => {
    if (worker.status === "idle" || interrupt) {
      record(worker, { type: "user_prompt", text });
    } else {
      const seq = record(worker, { type: "user_steer", status: "pending", text });
      later(APPLY_DELAY_MS, () =>
        record(worker, { type: "user_steer_applied", target_seq: seq }),
      );
    }
    worker.status = "running";
    later(TURN_DELAY_MS, () => finishTurn(worker, DEMO_REPLY));
  };

  const poll = ({ worker_id: id, since_seq: since = 0 }) => {
    const open = workers.filter(({ status }) => status !== "closed");
    const active = open.find(({ worker_id }) => worker_id === id) ?? open[0];
    showOnPage(active);
    return {
      conversation_id: CONVERSATION,
      workers: workers.map(({ events, permissions, ...worker }) => ({
        ...worker,
        last_seq: events.at(-1)?.seq ?? 0,
      })),
      active_worker_id: active?.worker_id ?? null,
      events: active?.events.filter(({ seq }) => seq > since) ?? [],
      next_seq: active?.events.at(-1)?.seq ?? 0,
      pending_permissions: active?.permissions ?? [],
      main_messages: [],
      diagnostics: { mcp_version: DEMO.version, daemon_version: DEMO.version, daemon_ok: true },
    };
  };
  const callTool = (name, args) => {
    if (name === "poll_events") return poll(args);
    const worker = workers.find(({ worker_id }) => worker_id === args.worker_id);
    if (!worker) return {};
    if (name === "resolve_permission") answer(worker, args.decision);
    if (name === "close_worker") worker.status = "closed";
    if (name === "set_worker_config") {
      for (const key of ["model", "thought_level", "mode"]) {
        if (args[key]) worker[key] = args[key];
      }
    }
    if (["steer_worker", "follow_up_worker", "interrupt_worker"].includes(name)) {
      if (worker.permissions.length > 0) {
        if (name === "follow_up_worker") return { error: "PERMISSION_PENDING" };
        const [permission] = worker.permissions.splice(0);
        record(worker, { type: "tool_call", ...permission, status: "cancelled" });
      }
      message(worker, args.prompt, name === "interrupt_worker");
    }
    return {};
  };

  // The banner and the example call follow these hidden inputs in CSS.
  const showOnPage = (active) => {
    const choice = active && document.getElementById(`worker-${active.page_id}`);
    if (choice) choice.checked = true;
    document.getElementById("db-answered").checked = workers.some(
      ({ page_id, permissions }) => page_id === "db" && permissions.length === 0,
    );
  };

  const respond = ({ id, method, params = {} }) => {
    if (method === "ui/initialize") {
      return send({
        id,
        result: { hostCapabilities: { serverTools: {}, message: {} }, hostContext: hostContext() },
      });
    }
    if (method === "tools/call") {
      const { error, ...structuredContent } = callTool(params.name, params.arguments ?? {});
      const result = error
        ? { isError: true, content: [{ type: "text", text: error }] }
        : { structuredContent };
      send({ id, result });
      if (params.name === "poll_events") requestAnimationFrame(() => pane.classList.add("live"));
      return;
    }
    if (id !== undefined) send({ id, result: {} });
  };
  addEventListener("message", ({ source, data }) => {
    if (frame && source === frame.contentWindow && data?.jsonrpc === "2.0" && data.method) {
      respond(data);
    }
  });

  const start = () => {
    run += 1;
    workers = startWorkers();
    frame?.remove();
    frame = document.createElement("iframe");
    frame.title = "The Telra sidebar with demo data";
    frame.src = "demo/sidebar.html";
    pane.append(frame);
    reset.hidden = false;
  };
  darkQuery.addEventListener("change", () => {
    if (frame) send({ method: "ui/notifications/host-context-changed", params: hostContext() });
  });
  reset.addEventListener("click", start);
  const nearby = new IntersectionObserver(
    ([entry]) => {
      if (!entry.isIntersecting) return;
      nearby.disconnect();
      start();
    },
    { rootMargin: LOAD_AHEAD },
  );
  nearby.observe(pane);
})();
