// Newest first. Only revisions that use the initialize handshake belong here.
export const STDIO_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

// Streamable HTTP was introduced in 2025-03-26; 2024-11-05 predates it (HTTP+SSE).
export const STREAMABLE_HTTP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;

export function negotiateProtocolVersion(
  requested: unknown,
  supported: readonly [string, ...string[]],
): string {
  if (typeof requested === "string" && supported.includes(requested)) {
    return requested;
  }
  return supported[0];
}

export interface RpcError {
  code: number;
  message: string;
  data?: Record<string, unknown>;
}
