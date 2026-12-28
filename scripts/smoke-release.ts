import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const STEP_TIMEOUT_MS = 20_000;
const SIDEBAR_URI = "ui://telra/sidebar.html";

interface Reply {
  id: number;
  result?: { serverInfo?: { version?: string }; contents?: { text?: string }[] };
}

/**
 * Unpack `archive` outside the repository and prove it runs: executable launchers,
 * MCP startup, sidebar assembly and daemon start/stop. Throws on the first failure.
 */
export function smokeRelease(archive: string, version: string): void {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-smoke-"));
  try {
    const pluginDir = path.join(workDir, "plugin");
    execFileSync("unzip", ["-q", archive, "-d", pluginDir], { timeout: STEP_TIMEOUT_MS });
    const bin = path.join(pluginDir, "bin");
    for (const launcher of fs.readdirSync(bin)) {
      fs.accessSync(path.join(bin, launcher), fs.constants.X_OK);
    }

    const env = {
      ...process.env,
      TELRA_RUNTIME_DIR: path.join(workDir, "run"),
      TELRA_SIDEBAR_HTML: path.join(pluginDir, "ui"),
    };
    const run = (launcher: string, args: string[], input = ""): string =>
      execFileSync(path.join(bin, launcher), args, {
        cwd: workDir,
        env,
        input,
        encoding: "utf8",
        timeout: STEP_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      });

    checkMcp(
      run(
        "telra-mcp",
        [],
        [
          { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
          { jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: SIDEBAR_URI } },
        ]
          .map((request) => `${JSON.stringify(request)}\n`)
          .join(""),
      ),
      version,
    );

    try {
      const health = JSON.parse(run("telra-ctl", ["status"])) as { ok?: boolean };
      if (!health.ok) throw new Error(`daemon is unhealthy: ${JSON.stringify(health)}`);
    } finally {
      run("telra-ctl", ["stop-daemon"]);
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function checkMcp(output: string, version: string): void {
  const replies = output
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Reply);
  const reported = replies.find((reply) => reply.id === 1)?.result?.serverInfo?.version;
  if (reported !== version) {
    throw new Error(`MCP server reports version ${reported}, expected ${version}`);
  }
  const html = replies.find((reply) => reply.id === 2)?.result?.contents?.[0]?.text;
  if (!html?.includes("<script>")) {
    throw new Error("MCP server did not return the assembled sidebar");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [archive, version] = process.argv.slice(2);
  if (!archive || !version) throw new Error("Usage: smoke-release.ts <archive.zip> <version>");
  smokeRelease(path.resolve(archive), version);
}
