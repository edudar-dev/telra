import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AcpClient } from "../../src/acp/acp-client.ts";
import { agentEnvironment, resolveSpawnCommand } from "../../src/acp/agent-process.ts";

// Answers session/new with the environment the process was started with.
const ENV_REPORT_SERVER_SCRIPT = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  const result = msg.method === "session/new"
    ? { sessionId: "env", env: process.env }
    : { protocolVersion: 1 };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
});
`;

const DAEMON_ONLY_VARIABLES = {
  ANTIGRAVITY_CSRF_TOKEN: "csrf-secret",
  ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5999",
  ANTIGRAVITY_CONVERSATION_ID: "conv-that-started-the-daemon",
};

const USER_VARIABLES = {
  HTTPS_PROXY: "http://proxy.example:8080",
  NO_PROXY: "localhost",
  ANTIGRAVITY_OTHER_SETTING: "kept",
};

async function readAgentEnvironment(env?: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const client = new AcpClient({
    command: process.execPath,
    args: ["-e", ENV_REPORT_SERVER_SCRIPT],
    env,
  });
  try {
    await client.ensureStarted();
    const res = await client.newSession({ cwd: process.cwd() });
    return (res as unknown as { env: NodeJS.ProcessEnv }).env;
  } finally {
    await client.close();
  }
}

function assertOnlyUserVariablesReached(received: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(DAEMON_ONLY_VARIABLES)) {
    assert.equal(received[name], undefined, `${name} reached the agent process`);
  }
  for (const [name, value] of Object.entries(USER_VARIABLES)) {
    assert.equal(received[name], value);
  }
  assert.equal(received.PATH ?? received.Path, process.env.PATH ?? process.env.Path);
}

describe("agent process environment", () => {
  it("starts the agent without the daemon's Antigravity variables", async () => {
    const env = { ...process.env, ...DAEMON_ONLY_VARIABLES, ...USER_VARIABLES };
    const received = await readAgentEnvironment(env);
    assertOnlyUserVariablesReached(received);
    assert.equal(env.ANTIGRAVITY_CSRF_TOKEN, DAEMON_ONLY_VARIABLES.ANTIGRAVITY_CSRF_TOKEN);
  });

  it("removes them from the daemon's own environment when none is given", async () => {
    const added = { ...DAEMON_ONLY_VARIABLES, ...USER_VARIABLES };
    const previous = Object.keys(added).map((name) => [name, process.env[name]] as const);
    Object.assign(process.env, added);
    try {
      assertOnlyUserVariablesReached(await readAgentEnvironment());
      assert.equal(
        process.env.ANTIGRAVITY_CSRF_TOKEN,
        DAEMON_ONLY_VARIABLES.ANTIGRAVITY_CSRF_TOKEN,
      );
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("matches the names regardless of case on Windows only", () => {
    const env = { Antigravity_Csrf_Token: "secret", Path: "C:\\Windows" };
    assert.deepEqual(agentEnvironment(env, "win32"), { Path: "C:\\Windows" });
    assert.deepEqual(agentEnvironment(env, "linux"), env);
  });
});

describe("resolveSpawnCommand", () => {
  it("leaves commands unchanged on POSIX", () => {
    const resolved = resolveSpawnCommand("agy", ["acp", "--sandbox"], {
      platform: "darwin",
      env: { PATH: "/usr/local/bin" },
    });
    assert.deepEqual(resolved, { command: "agy", args: ["acp", "--sandbox"] });
  });

  it("resolves bare agy to agy.exe via PATH and PATHEXT on Windows", () => {
    const files = new Set(["c:\\users\\dev\\appdata\\local\\agy\\bin\\agy.exe"]);
    const resolved = resolveSpawnCommand("agy", ["acp", "--sandbox"], {
      platform: "win32",
      env: {
        Path: "C:\\Windows\\System32;C:\\Users\\dev\\AppData\\Local\\agy\\bin",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      },
      isFile: (candidate) => files.has(candidate.toLowerCase()),
    });
    assert.deepEqual(resolved, {
      command: "C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.EXE",
      args: ["acp", "--sandbox"],
    });
  });

  it("wraps .cmd shims safely via cmd.exe without shell: true on Windows", () => {
    const cmdPath = "C:\\Program Files\\Antigravity\\agy.cmd";
    const resolved = resolveSpawnCommand("agy", ["acp", "--sandbox"], {
      platform: "win32",
      env: {
        PATH: "C:\\Program Files\\Antigravity",
        PATHEXT: ".EXE;.CMD",
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
      },
      isFile: (candidate) => candidate.toLowerCase() === cmdPath.toLowerCase(),
    });
    assert.deepEqual(resolved, {
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\Program Files\\Antigravity\\agy.CMD" acp --sandbox"'],
      windowsVerbatimArguments: true,
    });
  });

  it("prefers PATHEXT match over sibling extensionless file when command has a directory", () => {
    const extensionless = "C:\\Users\\dev\\AppData\\Roaming\\npm\\agy";
    const cmdShim = `${extensionless}.cmd`;
    const files = new Set([extensionless.toLowerCase(), cmdShim.toLowerCase()]);
    const resolved = resolveSpawnCommand(extensionless, ["acp", "C:\\My Dir\\"], {
      platform: "win32",
      env: {
        PATHEXT: ".EXE;.CMD",
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
      },
      isFile: (candidate) => files.has(candidate.toLowerCase()),
    });
    assert.deepEqual(resolved, {
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", `"${extensionless}.CMD acp "C:\\My Dir\\\\""`],
      windowsVerbatimArguments: true,
    });
  });
});
