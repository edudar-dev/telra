import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentProfile } from "../acp/agent-profile.ts";
import { WorkerError } from "../types.ts";

const SAFE_AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function resolveAgentsDir(overrideDir?: string): string {
  const configured = overrideDir?.trim() || process.env.TELRA_AGENTS_DIR?.trim();
  if (configured) {
    return path.resolve(configured);
  }
  return path.join(os.homedir(), agentProfile().roleDirectory);
}

export function stripYamlFrontmatter(raw: string): string {
  const normalized = raw.replace(/^\uFEFF/, "");
  const match = normalized.match(
    /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/,
  );
  if (!match) {
    return normalized.trim();
  }
  return normalized.slice(match[0].length).trim();
}

export function loadAgentRole(
  rawAgentName: string,
  overrideDir?: string,
): { agent: string; path: string; body: string } {
  const agent = rawAgentName.trim();
  if (!agent || !SAFE_AGENT_NAME_RE.test(agent) || agent.includes("..")) {
    throw new WorkerError("INVALID_INPUT", `Invalid agent name: "${rawAgentName}"`, { agent }, 400);
  }

  const agentsDir = resolveAgentsDir(overrideDir);
  const fileName = `${agent}.md`;
  const agentPath = path.resolve(agentsDir, fileName);
  const relative = path.relative(agentsDir, agentPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new WorkerError("INVALID_INPUT", `Invalid agent name: "${rawAgentName}"`, { agent }, 400);
  }

  let content: string;
  try {
    const stat = fs.statSync(agentPath);
    if (!stat.isFile()) {
      throw Object.assign(new Error("Not a file"), { code: "ENOENT" });
    }
    content = fs.readFileSync(agentPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
      throw new WorkerError(
        "AGENT_NOT_FOUND",
        `Agent role file not found: "${agent}" (expected ${agentPath})`,
        { agent, path: agentPath, agents_dir: agentsDir },
        404,
      );
    }
    throw err;
  }

  return {
    agent,
    path: agentPath,
    body: stripYamlFrontmatter(content),
  };
}
