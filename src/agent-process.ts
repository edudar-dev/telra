import fs from "node:fs";
import path from "node:path";

export interface ResolvedSpawnCommand {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

function defaultIsFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function quoteCmdArg(arg: string): string {
  if (/[\r\n]/.test(arg)) {
    throw new Error("Refusing to pass newline argument to Windows command wrapper");
  }
  if (!arg) return '""';
  // Note: double quotes do not prevent %VAR% expansion in cmd.exe.
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
  const escaped = arg.replace(/(\\+)(?="|$)/g, "$1$1").replace(/"/g, '""');
  return `"${escaped}"`;
}

/**
 * Resolve bare commands and `.cmd`/`.bat` shims on Windows without `shell: true`.
 * Node's `spawn()` does not search `PATHEXT` for batch wrappers and rejects direct
 * `.cmd`/`.bat` execution after CVE-2024-27980.
 */
export function resolveSpawnCommand(
  command: string,
  args: string[],
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    isFile?: (candidate: string) => boolean;
  } = {},
): ResolvedSpawnCommand {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { command, args };
  }
  const env = options.env ?? process.env;
  const isFile = options.isFile ?? defaultIsFile;
  const hasDir = command.includes("\\") || command.includes("/");
  const hasExt = path.win32.extname(command) !== "";
  let resolved = command;

  if (!hasExt) {
    const pathext = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .map((ext) => ext.trim())
      .filter(Boolean);
    if (hasDir) {
      for (const ext of pathext) {
        const candidate = `${command}${ext}`;
        if (isFile(candidate)) {
          resolved = candidate;
          break;
        }
      }
    } else {
      const pathValue = env.PATH ?? env.Path ?? "";
      const dirs = pathValue
        .split(";")
        .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
        .filter(Boolean);
      outer: for (const dir of dirs) {
        for (const ext of pathext) {
          const candidate = path.win32.join(dir, `${command}${ext}`);
          if (isFile(candidate)) {
            resolved = candidate;
            break outer;
          }
        }
      }
    }
  }

  const ext = path.win32.extname(resolved).toLowerCase();
  if (ext === ".cmd" || ext === ".bat") {
    const comspec = env.ComSpec ?? env.COMSPEC ?? "cmd.exe";
    const line = [quoteCmdArg(resolved), ...args.map(quoteCmdArg)].join(" ");
    return {
      command: comspec,
      args: ["/d", "/s", "/c", `"${line}"`],
      windowsVerbatimArguments: true,
    };
  }

  return { command: resolved, args };
}

// Antigravity sets these for whatever launched the daemon. The first two let a command
// call its local service, which only the daemon may do; the third names the
// conversation that happened to start the daemon, which is wrong for any other.
const DAEMON_ONLY_VARIABLES = new Set([
  "ANTIGRAVITY_CSRF_TOKEN",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_CONVERSATION_ID",
]);

/**
 * The environment an `agy acp` process starts with: `env` without the variables that
 * are only the daemon's. Windows matches the names regardless of case.
 */
export function agentEnvironment(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !DAEMON_ONLY_VARIABLES.has(platform === "win32" ? name.toUpperCase() : name),
    ),
  );
}
