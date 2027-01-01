import { daemonHttpRequest } from "./daemon/daemon-client.ts";
import { ensureDaemonRunning } from "./daemon/daemon-launch.ts";
import { parseHost } from "./daemon/host.ts";
import { syncLsConnectionFromEnv } from "./daemon/ls-connection.ts";
import { getRuntimeDir, readRuntimeInfo } from "./daemon/runtime.ts";
import type { WaitMode } from "./types.ts";
import { formatWorkerTree, type WorkerTreeEntry } from "./workers/worker-tree.ts";

function parseArgs(argv: string[]) {
  let command: string | undefined;
  const ids: string[] = [];
  const positionals: string[] = [];
  const selectedModes: WaitMode[] = [];
  let all = false;
  let tree = false;
  let conversationId = "";
  let hasConversationId = false;
  let timeoutSec = 60;
  let host = process.env.TELRA_HOST;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    const next = argv[i + 1];
    if (arg === "--host") {
      host = next ?? "";
      i++;
    } else if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length);
    } else if (command === undefined) {
      command = arg;
    } else if (arg === "--any") {
      selectedModes.push("any");
    } else if (arg === "--until-message") {
      selectedModes.push("until_message");
    } else if (arg === "--all-idle") {
      selectedModes.push("all_idle");
    } else if (arg === "--all") {
      all = true;
    } else if (arg === "--tree") {
      tree = true;
    } else if (arg === "--conversation-id" && next !== undefined) {
      conversationId = next.trim();
      hasConversationId = true;
      i++;
    } else if (arg.startsWith("--conversation-id=")) {
      conversationId = arg.slice(18).trim();
      hasConversationId = true;
    } else if (arg === "--ids" && next) {
      ids.push(
        ...next
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      i++;
    } else if (arg.startsWith("--ids=")) {
      ids.push(
        ...arg
          .slice(6)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (arg === "--timeout" && next) {
      const n = Number(next);
      if (Number.isFinite(n) && n > 0) timeoutSec = n;
      i++;
    } else if (arg.startsWith("--timeout=")) {
      const n = Number(arg.slice(10));
      if (Number.isFinite(n) && n > 0) timeoutSec = n;
    } else if (!arg.startsWith("-")) {
      positionals.push(arg.trim());
    }
  }

  if (!all && !hasConversationId) {
    conversationId = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() ?? "";
  }

  const uniqueModes = Array.from(new Set(selectedModes));
  return {
    host: parseHost(host),
    command: command ?? "help",
    mode: uniqueModes[0] ?? ("any" as WaitMode),
    modeConflict: uniqueModes.length > 1,
    all,
    tree,
    conversationId,
    hasConversationId,
    ids,
    positionals,
    timeoutSec,
  };
}

function usage(): void {
  process.stderr.write(
    [
      "Usage:",
      "  All commands accept --host antigravity|codex (default: TELRA_HOST or antigravity)",
      "  telra-ctl wait [--any | --until-message | --all-idle] [--ids id1,id2] [--conversation-id ID | --all] [--timeout SEC]",
      "  telra-ctl list [--tree] [--conversation-id ID | --all]",
      "  telra-ctl close <worker_id> [--conversation-id ID | --all]",
      "  telra-ctl status",
      "  telra-ctl stop-daemon",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const {
    command,
    mode,
    modeConflict,
    all,
    tree,
    conversationId,
    hasConversationId,
    ids,
    positionals,
    timeoutSec,
    host,
  } = parseArgs(process.argv.slice(2));

  if (command === "help" || command === "--help" || command === "-h") {
    usage();
    process.exit(0);
  }

  if (command === "stop-daemon") {
    const info = readRuntimeInfo(getRuntimeDir({ ...process.env, TELRA_HOST: host }), { host });
    if (!info) {
      process.stdout.write(`${JSON.stringify({ ok: true, stopped: false })}\n`);
      return;
    }
    try {
      const res = await daemonHttpRequest(info, "POST", "/shutdown", {}, 3_000);
      if (res.status !== 200) {
        process.stderr.write(
          `${JSON.stringify({ ok: false, stopped: false, error: `HTTP ${res.status}` })}\n`,
        );
        process.exit(1);
      }
      process.stdout.write(`${JSON.stringify({ ok: true, stopped: true })}\n`);
    } catch (err) {
      process.stderr.write(
        `${JSON.stringify({ ok: false, stopped: false, error: err instanceof Error ? err.message : String(err) })}\n`,
      );
      process.exit(1);
    }
    return;
  }

  if (command === "wait" && modeConflict) {
    process.stderr.write(
      `${JSON.stringify({ error: "Cannot combine --any, --until-message, and --all-idle" })}\n`,
    );
    process.exit(2);
  }

  if (command === "close") {
    const workerId = positionals[0] ?? "";
    if (positionals.length !== 1 || !workerId) {
      process.stderr.write(
        `${JSON.stringify({ error: "Usage: telra-ctl close <worker_id> [--conversation-id ID | --all]" })}\n`,
      );
      process.exit(2);
    }
  }

  const info = await ensureDaemonRunning({ host });
  await syncLsConnectionFromEnv(info);

  if (command === "status") {
    const res = await daemonHttpRequest(info, "GET", "/health");
    process.stdout.write(`${JSON.stringify(res.data)}\n`);
    return;
  }

  if (command === "list") {
    const query =
      !all && (hasConversationId || conversationId)
        ? `?conversation_id=${encodeURIComponent(conversationId)}`
        : "";
    const res = await daemonHttpRequest<{ workers?: WorkerTreeEntry[] }>(
      info,
      "GET",
      `/workers${query}`,
    );
    if (tree) {
      if (res.status >= 400) {
        process.stderr.write(`${JSON.stringify(res.data)}\n`);
        process.exit(1);
      }
      if (!Array.isArray(res.data?.workers)) {
        throw new Error("Invalid /workers response from daemon: expected workers array");
      }
      process.stdout.write(`${formatWorkerTree(res.data.workers)}\n`);
      return;
    }
    process.stdout.write(`${JSON.stringify(res.data)}\n`);
    return;
  }

  if (command === "close") {
    const workerId = positionals[0] ?? "";
    const body = all
      ? { worker_id: workerId }
      : { worker_id: workerId, conversation_id: conversationId };
    const res = await daemonHttpRequest(info, "POST", "/workers/close", body);
    process.stdout.write(`${JSON.stringify(res.data)}\n`);
    if (res.status >= 400) {
      process.exit(1);
    }
    return;
  }

  if (command === "wait") {
    const params = new URLSearchParams();
    if (ids.length > 0) params.set("ids", ids.join(","));
    if (!all && conversationId) params.set("conversation_id", conversationId);
    params.set("mode", mode);
    params.set("timeout", String(timeoutSec));
    const reqTimeoutMs = Math.max(5_000, (timeoutSec + 5) * 1000);
    const res = await daemonHttpRequest(
      info,
      "GET",
      `/wait?${params.toString()}`,
      undefined,
      reqTimeoutMs,
    );
    process.stdout.write(`${JSON.stringify(res.data)}\n`);
    if (res.status >= 400) {
      process.exit(1);
    }
    const reason = (res.data as { reason?: string })?.reason;
    if (reason === "timeout") {
      process.exit(124);
    }
    return;
  }

  usage();
  process.exit(2);
}

main().catch((err) => {
  process.stderr.write(
    `${JSON.stringify({ error: err instanceof Error ? err.message : String(err) })}\n`,
  );
  process.exit(1);
});
