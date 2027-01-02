import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { agentProfile } from "./agent-profile.ts";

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

/**
 * The environment a worker process starts with: `env` without the variables that
 * are only the daemon's. Windows matches the names regardless of case.
 */
export function agentEnvironment(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const { daemonOnlyVariables, environment } = agentProfile();
  const inherited = Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !daemonOnlyVariables.has(platform === "win32" ? name.toUpperCase() : name),
    ),
  );
  return { ...inherited, ...environment };
}

const LOGIN_STATUS_TIMEOUT_MS = 10_000;

/** The adapter runs the installed Codex CLI. Check the installed CLI and its login without
 * reading credentials or starting an interactive sign-in. */
export async function checkCodexLogin(env: NodeJS.ProcessEnv, cwd?: string) {
  const target = resolveSpawnCommand("codex", ["login", "status"], { env });
  try {
    await promisify(execFile)(target.command, target.args, {
      env,
      cwd,
      timeout: LOGIN_STATUS_TIMEOUT_MS,
      windowsHide: true,
      windowsVerbatimArguments: target.windowsVerbatimArguments,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error("Install the Codex CLI and put codex on PATH to run Codex workers.");
    }
    throw new Error(
      "Cannot verify Codex login. Run codex login status and sign in with codex login.",
    );
  }
}
