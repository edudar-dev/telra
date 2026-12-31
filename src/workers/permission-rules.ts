// What a user can trust one worker with for as long as it lives: a shell command or an MCP
// tool. Only the fields agy routes a call by are read, as titles are the model's text.

import { pickPermissionOption } from "../acp/permission-options.ts";
import type { PermissionOption, PermissionTarget } from "../types.ts";

export type PermissionRule =
  | { kind: "command"; words: string[]; cwd?: string; prefix: boolean }
  | { kind: "tool"; server: string; tool: string };

/** Longer commands are not worth trusting by name, and every poll carries the offer. */
const MAX_RULE_TEXT_LENGTH = 4096;

/** Outside quotes, these join or redirect commands, substitute text or escape it. */
const UNQUOTED_SPECIAL_RE = /[|&;<>()`$\\]/;
/** Double quotes still substitute and escape. */
const DOUBLE_QUOTED_SPECIAL_RE = /[`$\\]/;
/** Every control character but the tab, so no command spans lines. */
const CONTROL_RE = /[^\P{Cc}\t]/u;

/**
 * The words of one simple command, quotes kept, or undefined when the line is anything
 * more than that.
 */
function commandWords(line: string): string[] | undefined {
  if (line.length > MAX_RULE_TEXT_LENGTH || CONTROL_RE.test(line)) return undefined;
  const words: string[] = [];
  let word = "";
  let quote = "";
  for (const char of line) {
    if (quote) {
      if (quote === '"' && DOUBLE_QUOTED_SPECIAL_RE.test(char)) return undefined;
      if (char === quote) quote = "";
      word += char;
    } else if (char === " " || char === "\t") {
      if (word) words.push(word);
      word = "";
    } else {
      if (UNQUOTED_SPECIAL_RE.test(char)) return undefined;
      if (char === '"' || char === "'") quote = char;
      word += char;
    }
  }
  if (quote) return undefined;
  if (word) words.push(word);
  // Trimmed to a leading assignment, a rule would approve whatever program follows it.
  return words[0]?.includes("=") === false ? words : undefined;
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= MAX_RULE_TEXT_LENGTH;
}

/** What a permission request is for, when a rule can be made of it. */
export function permissionTarget(params: Record<string, unknown>): PermissionTarget | undefined {
  const toolCall = params.toolCall as { name?: unknown; rawInput?: unknown } | null | undefined;
  const input = (toolCall?.rawInput ?? {}) as Record<string, unknown>;
  if (toolCall?.name === "call_mcp_tool") {
    const { ServerName: server, ToolName: tool } = input;
    return isName(server) && isName(tool) ? { kind: "tool", server, tool } : undefined;
  }
  if (toolCall?.name !== "run_command") return undefined;
  const { CommandLine: command, Cwd: cwd, BypassSandbox: bypassSandbox } = input;
  // Leaving the sandbox is a separate permission, which agy asks the user for explicitly.
  if (bypassSandbox) return undefined;
  if (typeof command !== "string" || !commandWords(command)) return undefined;
  return { kind: "command", command, ...(typeof cwd === "string" ? { cwd } : {}) };
}

/**
 * Whether a request with these options can be trusted here: it can be allowed once, and
 * agy offers no lasting approval of its own.
 */
export function offersWorkerRule(options: PermissionOption[]): boolean {
  const offers = (decision: string) =>
    pickPermissionOption(options, decision).outcome.outcome === "selected";
  return offers("allow") && !offers("allow_always");
}

function isLeading(prefix: string[], words: string[]): boolean {
  return prefix.every((word, i) => word === words[i]);
}

/**
 * The rule for `target`. A command the user shortened becomes a rule for every command
 * starting with it. Undefined when `editedCommand` is not the leading words of the command.
 */
export function ruleFor(
  target: PermissionTarget,
  editedCommand?: string,
): PermissionRule | undefined {
  if (target.kind === "tool") return target;
  const words = commandWords(target.command);
  const kept = commandWords(editedCommand ?? target.command);
  if (!words || !kept || !isLeading(kept, words)) return undefined;
  const prefix = kept.length < words.length;
  if (prefix && kept.some((word) => UNQUOTED_SPECIAL_RE.test(word))) return undefined;
  return { kind: "command", words: kept, cwd: target.cwd, prefix };
}

export function ruleCovers(rule: PermissionRule, target: PermissionTarget): boolean {
  if (rule.kind === "tool") {
    return target.kind === "tool" && target.server === rule.server && target.tool === rule.tool;
  }
  if (target.kind !== "command" || target.cwd !== rule.cwd) return false;
  const words = commandWords(target.command);
  if (!words || !isLeading(rule.words, words)) return false;
  // Shells disagree on where quotes end, so quoting does not make these safe in unseen text.
  if (rule.prefix) return !UNQUOTED_SPECIAL_RE.test(target.command);
  return words.length === rule.words.length;
}
