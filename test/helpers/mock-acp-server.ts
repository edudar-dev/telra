import readline from "node:readline";
import { runCtl, runHook, runMcpSession } from "./worker-test-utils.ts";

interface ActivePrompt {
  id: string | number;
  text: string;
  timer?: NodeJS.Timeout;
  trailingTimer?: NodeJS.Timeout;
  cancelled?: boolean;
}

interface MockSession {
  sessionId: string;
  cwd: string;
  mcpServers: Array<{
    name?: string;
    url?: string;
    headers?: Array<{ name: string; value: string }>;
  }>;
  configOrder: string[];
  activePrompts: ActivePrompt[];
  openPermissions: Set<string>;
  /** `[ASK_TOOL]` requests awaiting an answer, by request id, with their prompt's id. */
  toolAsks: Map<string, string | number>;
}

function findBusServer(session: MockSession) {
  return session.mcpServers.find((s) => s.name?.startsWith("telra_bus"));
}

const sessions = new Map<string, MockSession>();
let nextSessionNum = 1;
let nextPermNum = 1;

function send(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function emitUpdate(sessionId: string, update: Record<string, unknown>): void {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

function emitChunk(sessionId: string, text: string): void {
  emitUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  });
}

async function callLoopbackMcp(
  session: MockSession,
  method: string,
  params?: Record<string, unknown>,
): Promise<unknown> {
  const bus = findBusServer(session);
  if (!bus?.url) return null;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  for (const h of bus.headers ?? []) {
    headers[h.name] = h.value;
  }
  const res = await fetch(bus.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 9001,
      method,
      ...(params ? { params } : {}),
    }),
  });
  return res.json();
}

async function callLoopbackPostMessage(
  session: MockSession,
  recipient: string,
  body: string,
): Promise<void> {
  await callLoopbackMcp(session, "tools/call", {
    name: "post_message",
    arguments: { recipient, body },
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: { id?: string | number; method?: string; params?: Record<string, unknown> };
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response to our session/request_permission call
  if (msg.id !== undefined && msg.method === undefined) {
    const key = String(msg.id);
    for (const s of sessions.values()) {
      const promptId = s.toolAsks.get(key);
      if (promptId !== undefined && s.openPermissions.delete(key)) {
        s.toolAsks.delete(key);
        emitChunk(s.sessionId, JSON.stringify((msg as { result?: unknown }).result));
        send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
        continue;
      }
      if (s.openPermissions.delete(key)) {
        emitUpdate(s.sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: `perm-${key}`,
          title: "Permission resolved",
          status: "completed",
        });
      }
    }
    return;
  }

  const method = msg.method;
  const params = msg.params ?? {};
  const id = msg.id;

  if (method === "initialize" && id !== undefined) {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: "mock-acp", version: "1.0.0" },
      },
    });
    return;
  }

  if ((method === "session/new" || method === "session/resume") && id !== undefined) {
    // Unique across processes, as a resumed session keeps the id another one gave it.
    const sessionId =
      method === "session/new"
        ? `sess-${process.pid}-${nextSessionNum++}`
        : String(params.sessionId ?? "");
    if (!sessionId.startsWith("sess-")) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: "Unknown session" } });
      return;
    }
    const session: MockSession = {
      sessionId,
      cwd: String(params.cwd ?? process.cwd()),
      mcpServers: Array.isArray(params.mcpServers)
        ? (params.mcpServers as MockSession["mcpServers"])
        : [],
      configOrder: [],
      activePrompts: [],
      openPermissions: new Set(),
      toolAsks: new Map(),
    };
    sessions.set(sessionId, session);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId,
        ...(process.argv.includes("--choices") && {
          configOptions: [
            {
              id: "model",
              type: "select",
              currentValue: "baseline",
              options: [
                { value: "baseline", name: "Baseline" },
                { value: "fast", name: "Fast" },
              ],
            },
          ],
        }),
      },
    });
    return;
  }

  if (method === "session/set_config_option" && id !== undefined) {
    const sessionId = String(params.sessionId ?? "");
    const configId = String(params.configId ?? "");
    const value = String(params.value ?? "");
    const session = sessions.get(sessionId);
    if (!session) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown session" } });
      return;
    }
    // Stands for an agent process that dies while a session is being configured.
    if (configId === "thought_level" && value === "exit-agent") process.exit(1);
    if (configId === "thought_level" && value === "unsupported-effort") {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Effort "${value}" not supported for this model` },
      });
      return;
    }
    session.configOrder.push(`${configId}=${value}`);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        ok: true,
        configOrder: session.configOrder,
        ...(value === "fast" && {
          configOptions: [
            {
              id: "model",
              type: "select",
              currentValue: "fast",
              options: [{ value: "fast", name: "Fast" }],
            },
            {
              id: "thought_level",
              type: "select",
              currentValue: "short",
              options: [{ value: "short", name: "Brief" }],
            },
          ],
        }),
      },
    });
    return;
  }

  if (method === "session/cancel") {
    const sessionId = String(params.sessionId ?? "");
    const session = sessions.get(sessionId);
    if (!session) return;
    // `[IGNORE_CANCEL]` leaves a turn running, so a test can end the process under it.
    const active = session.activePrompts.filter((p) => !p.text.includes("[IGNORE_CANCEL]"));
    session.activePrompts = session.activePrompts.filter((p) => !active.includes(p));
    for (const p of active) {
      p.cancelled = true;
      if (p.timer) clearTimeout(p.timer);
      if (p.trailingTimer) clearTimeout(p.trailingTimer);
      emitChunk(sessionId, "[cancelled]");
      send({ jsonrpc: "2.0", id: p.id, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (method === "session/prompt" && id !== undefined) {
    const sessionId = String(params.sessionId ?? "");
    const session = sessions.get(sessionId);
    if (!session) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown session" } });
      return;
    }

    // Mimic agy acp returning -32603 when a permission is open!
    if (session.openPermissions.size > 0) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: "Internal error: permission request already open" },
      });
      return;
    }

    const promptArr = Array.isArray(params.prompt)
      ? (params.prompt as Array<{ text?: string }>)
      : [];
    const text = promptArr.map((p) => p.text ?? "").join("");

    // Say how to reach this session's telra_bus, for a test to call it on its own connection
    if (text.trim() === "[BUS_ENDPOINT]") {
      const bus = findBusServer(session);
      emitChunk(sessionId, JSON.stringify({ url: bus?.url, headers: bus?.headers }));
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    // List tools exposed by telra_bus over HTTP MCP
    if (text.trim() === "[BUS_LIST_TOOLS]") {
      const rpc = await callLoopbackMcp(session, "tools/list");
      emitChunk(sessionId, JSON.stringify(rpc));
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    // Run a telra_workers server below this process, as agy does for installed plugins
    const hostMcpMatch = text.match(/^\[HOST_MCP:([\s\S]*)\]$/);
    if (hostMcpMatch) {
      // The runtime directory this process was given, as agy passes it on.
      const replies = await runMcpSession(JSON.parse(hostMcpMatch[1] ?? "[]") as unknown[], {
        TELRA_RUNTIME_DIR: process.env.TELRA_RUNTIME_DIR ?? "",
      });
      emitChunk(sessionId, JSON.stringify(replies));
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    // Run telra-ctl and the hook below this process, as a worker's shell command would,
    // with the service variables agy gives it: [HOST_SYNC:{"env":{...},"hookPayload":{...}}]
    const hostSyncMatch = text.match(/^\[HOST_SYNC:([\s\S]*)\]$/);
    if (hostSyncMatch) {
      const { env, hookPayload } = JSON.parse(hostSyncMatch[1] ?? "{}");
      const runtimeDir = process.env.TELRA_RUNTIME_DIR ?? "";
      const ctl = await runCtl(runtimeDir, ["status"], env);
      const hook = await runHook(runtimeDir, hookPayload, env);
      emitChunk(sessionId, JSON.stringify({ ctlCode: ctl.code, hookOutput: hook.stdout }));
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    // Invoke any telra_bus tool over HTTP MCP: [BUS_CALL:<toolName>:<jsonArgs>]
    const busCallMatch = text.match(/^\[BUS_CALL:([^:]+):([\s\S]*)\]$/);
    if (busCallMatch) {
      const toolName = busCallMatch[1] ?? "";
      const rawArgs = busCallMatch[2] ?? "{}";
      const parsedArgs = JSON.parse(rawArgs) as Record<string, unknown>;
      const rpc = await callLoopbackMcp(session, "tools/call", {
        name: toolName,
        arguments: parsedArgs,
      });
      emitChunk(sessionId, JSON.stringify(rpc));
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    // Emit recorded configOrder when asked
    if (text.includes("[REPORT_CONFIG_ORDER]")) {
      emitChunk(sessionId, `ORDER:${session.configOrder.join(",")}`);
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    // Emit usage_update notification when asked
    const usageMatch = text.match(/\[EMIT_USAGE:(-?\d+):(-?\d+)\]/);
    if (usageMatch) {
      const used = Number(usageMatch[1]);
      const size = Number(usageMatch[2]);
      emitUpdate(sessionId, { sessionUpdate: "usage_update", used, size });
      emitChunk(sessionId, `usage:${used}/${size}`);
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("[EMIT_INVALID_USAGE]")) {
      emitUpdate(sessionId, { sessionUpdate: "usage_update", used: "bad", size: 0 });
      emitUpdate(sessionId, { sessionUpdate: "usage_update", used: 10, size: 0.5 });
      emitChunk(sessionId, "usage:invalid");
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    // Slow task that supports mid-turn concurrent steering (P1 early end_turn + trailing chunks)
    if (text.includes("[SLOW_STEER_P1]")) {
      const p1: ActivePrompt = { id, text };
      session.activePrompts.push(p1);
      emitChunk(sessionId, "P1-start ");
      p1.timer = setTimeout(() => {
        if (p1.cancelled) return;
        const idx = session.activePrompts.indexOf(p1);
        if (idx >= 0) session.activePrompts.splice(idx, 1);
        emitChunk(sessionId, "P1-done");
        send({ jsonrpc: "2.0", id: p1.id, result: { stopReason: "end_turn" } });
      }, 600);
      return;
    }

    // Concurrent P2: immediately resolve active P1 with end_turn while still sending a trailing P1 chunk!
    if (text.includes("[STEER_P2]")) {
      const prevPrompts = session.activePrompts.splice(0, session.activePrompts.length);
      for (const p1 of prevPrompts) {
        if (p1.timer) clearTimeout(p1.timer);
        send({ jsonrpc: "2.0", id: p1.id, result: { stopReason: "end_turn" } });
        p1.trailingTimer = setTimeout(() => {
          emitChunk(sessionId, "P1-trailing ");
        }, 40);
      }

      const p2: ActivePrompt = { id, text };
      session.activePrompts.push(p2);
      p2.timer = setTimeout(() => {
        if (p2.cancelled) return;
        const idx = session.activePrompts.indexOf(p2);
        if (idx >= 0) session.activePrompts.splice(idx, 1);
        emitChunk(sessionId, "P2-applied-done");
        send({ jsonrpc: "2.0", id: p2.id, result: { stopReason: "end_turn" } });
      }, 250);
      return;
    }

    // Ask permission for the given tool call and echo the answer: [ASK_TOOL:<toolCallJson>].
    // `$BUS` stands for the name this session's telra_bus server was given.
    const toolAsk = text.match(/^\[ASK_TOOL:([\s\S]*)\]$/);
    if (toolAsk) {
      const permId = `req-${nextPermNum++}`;
      session.openPermissions.add(permId);
      session.toolAsks.set(permId, id);
      const busName = findBusServer(session)?.name ?? "";
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: JSON.parse((toolAsk[1] ?? "{}").replaceAll("$BUS", busName)),
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      });
      return;
    }

    // Open a permission request and wait for decision
    if (text.includes("[ASK_PERMISSION]")) {
      const permId = `req-${nextPermNum++}`;
      session.openPermissions.add(permId);
      const p: ActivePrompt = { id, text };
      session.activePrompts.push(p);
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: `tc-${permId}`, title: "Run shell command" },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        },
      });
      p.timer = setTimeout(() => {
        if (p.cancelled) return;
        const idx = session.activePrompts.indexOf(p);
        if (idx >= 0) session.activePrompts.splice(idx, 1);
        emitChunk(sessionId, "after-perm");
        send({ jsonrpc: "2.0", id: p.id, result: { stopReason: "end_turn" } });
      }, 900);
      return;
    }

    // Post message to main via loopback HTTP MCP server
    if (text.includes("[POST_MAIN]")) {
      const p: ActivePrompt = { id, text };
      session.activePrompts.push(p);
      emitChunk(sessionId, "posting to main...");
      void callLoopbackPostMessage(session, "main", "hello from worker").catch(() => {});
      p.timer = setTimeout(() => {
        if (p.cancelled) return;
        const idx = session.activePrompts.indexOf(p);
        if (idx >= 0) session.activePrompts.splice(idx, 1);
        emitChunk(sessionId, "done");
        send({ jsonrpc: "2.0", id: p.id, result: { stopReason: "end_turn" } });
      }, 1500);
      return;
    }

    // Emit chunk containing a mention then wait so cancellation can be verified to suppress handoff
    const slowMentionMatch = text.match(/\[SLOW_MENTION:([^\]]+)\]/);
    if (slowMentionMatch) {
      const p: ActivePrompt = { id, text };
      session.activePrompts.push(p);
      emitChunk(sessionId, `${slowMentionMatch[1] ?? ""} working...`);
      p.timer = setTimeout(() => {
        if (p.cancelled) return;
        const idx = session.activePrompts.indexOf(p);
        if (idx >= 0) session.activePrompts.splice(idx, 1);
        emitChunk(sessionId, "slow-done");
        send({ jsonrpc: "2.0", id: p.id, result: { stopReason: "end_turn" } });
      }, 5000);
      return;
    }

    // Emit partial text then fail with JSON-RPC error
    const errorAfterMatch = text.match(/\[ERROR_AFTER_CHUNK:([^\]]+)\]/);
    if (errorAfterMatch) {
      emitChunk(sessionId, errorAfterMatch[1] ?? "");
      send({ jsonrpc: "2.0", id, error: { code: -32000, message: "simulated turn failure" } });
      return;
    }

    // Slow cancelable task
    if (text.includes("[SLOW_TASK]")) {
      const p: ActivePrompt = { id, text };
      session.activePrompts.push(p);
      emitChunk(sessionId, "working...");
      p.timer = setTimeout(() => {
        if (p.cancelled) return;
        const idx = session.activePrompts.indexOf(p);
        if (idx >= 0) session.activePrompts.splice(idx, 1);
        emitChunk(sessionId, "slow-done");
        send({ jsonrpc: "2.0", id: p.id, result: { stopReason: "end_turn" } });
      }, 5000);
      return;
    }

    // Post message to peer via loopback HTTP MCP server: [POST_PEER:<recipient>:<message>]
    const postPeerMatch = text.match(/\[POST_PEER:([^:\]]+):([^\]]*)\]/);
    if (postPeerMatch) {
      const recipient = postPeerMatch[1] ?? "";
      const body = postPeerMatch[2] ?? "";
      await callLoopbackPostMessage(session, recipient, body).catch(() => {});
      const trailingReply = text.match(/\[REPLY:([\s\S]*)\]/);
      emitChunk(sessionId, trailingReply?.[1] ?? `posted:${recipient}`);
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    // Finite bounce helper for multi-hop peer loop tests:
    // [Message from <name> (...)]\n... BOUNCE:<remaining>:<mode>
    // mode = "main" posts to main when remaining reaches 0; mode = "idle" stops quietly.
    const bounceMatch = text.match(/BOUNCE:(\d+):(main|idle)/);
    if (text.startsWith("[Message from ") && bounceMatch) {
      const remaining = Number(bounceMatch[1] ?? "0");
      const finalAction = bounceMatch[2] ?? "idle";
      const senderMatch = text.match(/^\[Message from ([^\s(]+)/);
      const senderName = senderMatch?.[1] ?? "";
      const p: ActivePrompt = { id, text };
      session.activePrompts.push(p);
      p.timer = setTimeout(async () => {
        if (p.cancelled) return;
        const idx = session.activePrompts.indexOf(p);
        if (idx >= 0) session.activePrompts.splice(idx, 1);
        if (remaining > 0 && senderName) {
          emitChunk(sessionId, `@${senderName} BOUNCE:${remaining - 1}:${finalAction}`);
        } else if (finalAction === "main") {
          await callLoopbackPostMessage(session, "main", "loop-complete").catch(() => {});
          emitChunk(sessionId, "loop-complete");
        } else {
          emitChunk(sessionId, "loop-settled");
        }
        send({ jsonrpc: "2.0", id: p.id, result: { stopReason: "end_turn" } });
      }, 25);
      return;
    }

    // Bounce test helper for bidirectional peer handoffs
    if (text.startsWith("[Message from ") && text.includes("PING_PONG")) {
      const senderMatch = text.match(/^\[Message from ([^\s(]+)/);
      const senderName = senderMatch?.[1] ?? "";
      if (senderName) {
        emitChunk(sessionId, `@${senderName} PING_PONG`);
      } else {
        emitChunk(sessionId, "PING_PONG");
      }
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    // Direct reply text hook (useful for auto-mention tests): [REPLY:<text>]
    const replyMatch = text.match(/^\[REPLY:([\s\S]*)\]$/);
    if (replyMatch) {
      emitChunk(sessionId, replyMatch[1] ?? "");
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    // Default fast reply
    emitChunk(sessionId, `echo:${text}`);
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
});
