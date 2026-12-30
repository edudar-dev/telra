import fs from "node:fs";
import readline from "node:readline";

export interface DemoToolStep {
  toolCallId: string;
  title: string;
  kind?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  finalStatus?: "completed" | "failed";
  diff?: {
    path: string;
    oldText: string;
    newText: string;
  };
}

export interface DemoScenario {
  behavior: "idle" | "running" | "needs_permission" | "error";
  thought: string;
  tools: DemoToolStep[];
  chunks: string[];
  streamChunks?: string[];
  permission?: {
    toolCallId: string;
    title: string;
    afterAllowText: string;
    afterDenyText: string;
  };
  errorMessage?: string;
  postMainMessage?: string;
}

interface ActivePrompt {
  id: string | number;
  text: string;
  timers: NodeJS.Timeout[];
  cancelled: boolean;
}

interface DemoSession {
  sessionId: string;
  cwd: string;
  mcpServers: Array<{
    name?: string;
    url?: string;
    headers?: Array<{ name: string; value: string }>;
  }>;
  activePrompts: ActivePrompt[];
  openPermissions: Map<
    string,
    {
      prompt: ActivePrompt;
      toolCallId: string;
      afterAllowText: string;
      afterDenyText: string;
    }
  >;
}

const sessions = new Map<string, DemoSession>();
let nextSessionNum = 1;
let nextPermNum = 1;
let nextInteractiveToolNum = 1;

function loadScenarios(): Record<string, DemoScenario> {
  const filePath = process.env.TELRA_DEMO_SCENARIOS_FILE?.trim();
  if (!filePath) return {};
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object") {
      return parsed as Record<string, DemoScenario>;
    }
  } catch {
    // Fall back to interactive behavior when no manifest is present.
  }
  return {};
}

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

function emitThought(sessionId: string, text: string): void {
  emitUpdate(sessionId, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text },
  });
}

function emitChunk(sessionId: string, text: string): void {
  emitUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  });
}

function schedule(prompt: ActivePrompt, delayMs: number, fn: () => void): void {
  const timer = setTimeout(() => {
    if (prompt.cancelled) return;
    fn();
  }, delayMs);
  prompt.timers.push(timer);
}

function finishPrompt(session: DemoSession, prompt: ActivePrompt, stopReason = "end_turn"): void {
  if (prompt.cancelled) return;
  for (const timer of prompt.timers) clearTimeout(timer);
  prompt.timers = [];
  const idx = session.activePrompts.indexOf(prompt);
  if (idx >= 0) session.activePrompts.splice(idx, 1);
  send({ jsonrpc: "2.0", id: prompt.id, result: { stopReason } });
}

function failPrompt(
  session: DemoSession,
  prompt: ActivePrompt,
  code: number,
  message: string,
): void {
  if (prompt.cancelled) return;
  for (const timer of prompt.timers) clearTimeout(timer);
  prompt.timers = [];
  const idx = session.activePrompts.indexOf(prompt);
  if (idx >= 0) session.activePrompts.splice(idx, 1);
  send({ jsonrpc: "2.0", id: prompt.id, error: { code, message } });
}

async function callLoopbackPostMessage(
  session: DemoSession,
  recipient: string,
  body: string,
): Promise<void> {
  const bus = session.mcpServers.find((s) => s.name?.startsWith("telra_bus"));
  if (!bus?.url) return;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  for (const h of bus.headers ?? []) {
    headers[h.name] = h.value;
  }
  await fetch(bus.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 9000 + nextInteractiveToolNum++,
      method: "tools/call",
      params: {
        name: "post_message",
        arguments: { recipient, body },
      },
    }),
  });
}

function emitToolSteps(
  sessionId: string,
  prompt: ActivePrompt,
  tools: DemoToolStep[],
  baseDelayMs: number,
): number {
  let cursor = baseDelayMs;
  for (const tool of tools) {
    const startDelay = cursor;
    cursor += 35;
    const endDelay = cursor;
    cursor += 20;

    schedule(prompt, startDelay, () => {
      emitUpdate(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: tool.toolCallId,
        title: tool.title,
        kind: tool.kind ?? "execute",
        status: "in_progress",
        rawInput: tool.rawInput,
      });
    });

    schedule(prompt, endDelay, () => {
      emitUpdate(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: tool.toolCallId,
        title: tool.title,
        kind: tool.kind ?? "execute",
        status: tool.finalStatus ?? "completed",
        rawOutput: tool.rawOutput,
        ...(tool.diff
          ? {
              content: [
                {
                  type: "diff",
                  path: tool.diff.path,
                  oldText: tool.diff.oldText,
                  newText: tool.diff.newText,
                },
              ],
            }
          : {}),
      });
    });
  }
  return cursor;
}

function runScenario(session: DemoSession, prompt: ActivePrompt, scenario: DemoScenario): void {
  const sessionId = session.sessionId;
  emitThought(sessionId, scenario.thought);
  let cursor = emitToolSteps(sessionId, prompt, scenario.tools, 25);

  if (scenario.behavior === "error") {
    schedule(prompt, cursor + 20, () => {
      failPrompt(
        session,
        prompt,
        -32000,
        scenario.errorMessage ?? "Simulated worker failure during tool execution",
      );
    });
    return;
  }

  if (scenario.behavior === "needs_permission") {
    const perm = scenario.permission ?? {
      toolCallId: `perm-tc-${nextPermNum}`,
      title: "Run shell command: npm test -- --update-snapshots",
      afterAllowText: "Permission approved. Command succeeded with 0 errors.",
      afterDenyText: "Permission denied. Skipped the command and noted the manual step.",
    };
    schedule(prompt, cursor + 20, () => {
      const permId = `demo-perm-${nextPermNum++}`;
      session.openPermissions.set(permId, {
        prompt,
        toolCallId: perm.toolCallId,
        afterAllowText: perm.afterAllowText,
        afterDenyText: perm.afterDenyText,
      });
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: perm.toolCallId, title: perm.title },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "allow_always", name: "Always Allow", kind: "allow_always" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        },
      });
    });
    return;
  }

  for (const chunk of scenario.chunks) {
    const delayAt = cursor;
    cursor += 25;
    schedule(prompt, delayAt, () => emitChunk(sessionId, chunk));
  }

  if (scenario.postMainMessage) {
    const msg = scenario.postMainMessage;
    schedule(prompt, cursor + 10, () => {
      void callLoopbackPostMessage(session, "main", msg).catch(() => {});
    });
  }

  if (scenario.behavior === "running") {
    const extra = scenario.streamChunks ?? [
      "\n- Checking edge cases and verifying invariants...",
      "\n- Running targeted regression suite...",
      "\n- Reviewing diff coverage before finalizing...",
    ];
    let streamDelay = cursor + 4_000;
    for (const chunk of extra) {
      const at = streamDelay;
      streamDelay += 6_000;
      schedule(prompt, at, () => emitChunk(sessionId, chunk));
    }
    // Keep the demo worker visibly running for up to 10 minutes unless steered/interrupted.
    schedule(prompt, 10 * 60 * 1000, () => {
      emitChunk(sessionId, "\n\nCompleted background pass.");
      finishPrompt(session, prompt, "end_turn");
    });
    return;
  }

  schedule(prompt, cursor + 20, () => {
    finishPrompt(session, prompt, "end_turn");
  });
}

function runInteractivePrompt(session: DemoSession, prompt: ActivePrompt, wasSteer: boolean): void {
  const sessionId = session.sessionId;
  const tcId = `interactive-${nextInteractiveToolNum++}`;
  const preview = prompt.text.length > 90 ? `${prompt.text.slice(0, 87)}...` : prompt.text;

  schedule(prompt, 40, () => {
    emitThought(
      sessionId,
      wasSteer
        ? `Incorporating mid-turn steer: "${preview}". Adjusting current plan without losing prior progress.`
        : `Processing follow-up request: "${preview}". Inspecting relevant workspace state.`,
    );
  });

  schedule(prompt, 120, () => {
    emitUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: tcId,
      title: wasSteer ? "apply_steer_update" : "inspect_workspace",
      kind: "execute",
      status: "in_progress",
      rawInput: { prompt: preview },
    });
  });

  schedule(prompt, 320, () => {
    emitUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: tcId,
      title: wasSteer ? "apply_steer_update" : "inspect_workspace",
      kind: "execute",
      status: "completed",
      rawOutput: { ok: true, mode: wasSteer ? "steered" : "follow_up" },
    });
  });

  schedule(prompt, 420, () => {
    emitChunk(
      sessionId,
      wasSteer
        ? `\n\n### Steer Applied\nAdjusted course based on: \`${preview}\`.\n- Updated current execution plan\n- Verified existing edits remain clean`
        : `Handled follow-up: \`${preview}\`.\n\n- Inspected affected modules\n- Confirmed checks pass in demo mode`,
    );
  });

  schedule(prompt, 520, () => {
    finishPrompt(session, prompt, "end_turn");
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: {
    id?: string | number;
    method?: string;
    params?: Record<string, unknown>;
    result?: Record<string, unknown>;
  };
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response to an outgoing session/request_permission call
  if (msg.id !== undefined && msg.method === undefined) {
    const key = String(msg.id);
    for (const session of sessions.values()) {
      const pending = session.openPermissions.get(key);
      if (!pending) continue;
      session.openPermissions.delete(key);

      const outcome = (msg.result?.outcome ?? {}) as { outcome?: string; optionId?: string };
      const allowed =
        outcome.outcome === "selected" &&
        typeof outcome.optionId === "string" &&
        /allow/i.test(outcome.optionId);

      emitUpdate(session.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: pending.toolCallId,
        title: allowed ? "Permission approved" : "Permission denied",
        status: allowed ? "completed" : "failed",
      });
      emitChunk(session.sessionId, allowed ? pending.afterAllowText : pending.afterDenyText);
      finishPrompt(session, pending.prompt, "end_turn");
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
        agentInfo: { name: "telra-demo-acp", version: "0.1.0" },
      },
    });
    return;
  }

  if (method === "session/new" && id !== undefined) {
    const sessionId = `demo-sess-${nextSessionNum++}`;
    sessions.set(sessionId, {
      sessionId,
      cwd: String(params.cwd ?? process.cwd()),
      mcpServers: Array.isArray(params.mcpServers)
        ? (params.mcpServers as DemoSession["mcpServers"])
        : [],
      activePrompts: [],
      openPermissions: new Map(),
    });
    send({ jsonrpc: "2.0", id, result: { sessionId } });
    return;
  }

  if (method === "session/set_config_option" && id !== undefined) {
    const sessionId = String(params.sessionId ?? "");
    if (!sessions.has(sessionId)) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown session" } });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { ok: true } });
    return;
  }

  if (method === "session/cancel") {
    const sessionId = String(params.sessionId ?? "");
    const session = sessions.get(sessionId);
    if (!session) return;
    session.openPermissions.clear();
    const active = session.activePrompts.splice(0, session.activePrompts.length);
    for (const p of active) {
      p.cancelled = true;
      for (const timer of p.timers) clearTimeout(timer);
      p.timers = [];
      emitChunk(sessionId, "\n\n_Turn cancelled._");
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

    // Handle concurrent mid-turn steer (P2): resolve prior prompt(s) early with end_turn.
    const wasSteer = session.activePrompts.length > 0;
    if (wasSteer) {
      const prevPrompts = session.activePrompts.splice(0, session.activePrompts.length);
      for (const prev of prevPrompts) {
        for (const timer of prev.timers) clearTimeout(timer);
        prev.timers = [];
        send({ jsonrpc: "2.0", id: prev.id, result: { stopReason: "end_turn" } });
      }
    }

    const prompt: ActivePrompt = { id, text, timers: [], cancelled: false };
    session.activePrompts.push(prompt);

    const scenarios = loadScenarios();
    const matched = scenarios[text];
    if (matched) {
      runScenario(session, prompt, matched);
      return;
    }

    runInteractivePrompt(session, prompt, wasSteer);
  }
});
