export type Host = "antigravity" | "codex";

/** Older installations omit the host and use Antigravity's directories. */
export function parseHost(value = "antigravity"): Host {
  if (value === "antigravity" || value === "codex") return value;
  throw new Error(`Unknown host "${value}". Expected antigravity or codex.`);
}

/** Preserve the original Antigravity paths, including saved workers. */
export function hostSuffix(host: Host): string {
  return host === "antigravity" ? "" : `-${host}`;
}
