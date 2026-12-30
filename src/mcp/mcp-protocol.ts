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

// Revisions without a handshake: every request names its own version and capabilities.
export const STATELESS_PROTOCOL_VERSIONS = ["2026-07-28"] as const;

export const INVALID_PARAMS = -32602;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

export const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";

const CACHEABLE_METHODS = new Set([
  "server/discover",
  "tools/list",
  "resources/list",
  "resources/read",
]);
// Lists differ by caller and the sidebar changes with a plugin update, so no result may
// be shared between callers or reused later.
const CACHE_HINTS = { ttlMs: 0, cacheScope: "private" } as const;

export interface RpcError {
  code: number;
  message: string;
  data?: Record<string, unknown>;
}

/** How a request is to be served, judged from its body alone. */
export type RequestEnvelope =
  | { era: "handshake" }
  | { era: "stateless"; clientCapabilities: Record<string, unknown> }
  | { era: "rejected"; error: RpcError };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidMeta(key: string): RequestEnvelope {
  return {
    era: "rejected",
    error: { code: INVALID_PARAMS, message: `Missing or invalid _meta["${key}"]` },
  };
}

/**
 * A request that carries the protocol version in `_meta`, or `server/discover`, is
 * stateless; anything else belongs to a client that uses `initialize`.
 */
export function readRequestEnvelope(
  method: string | undefined,
  params: Record<string, unknown>,
): RequestEnvelope {
  const meta = isRecord(params._meta) ? params._meta : {};
  if (method !== "server/discover" && !Object.hasOwn(meta, PROTOCOL_VERSION_META_KEY)) {
    return { era: "handshake" };
  }

  const version = meta[PROTOCOL_VERSION_META_KEY];
  if (typeof version !== "string") {
    return invalidMeta(PROTOCOL_VERSION_META_KEY);
  }
  const supported: readonly string[] = STATELESS_PROTOCOL_VERSIONS;
  if (!supported.includes(version)) {
    return {
      era: "rejected",
      error: {
        code: UNSUPPORTED_PROTOCOL_VERSION,
        message: "Unsupported protocol version",
        data: { supported: [...supported], requested: version },
      },
    };
  }
  const clientCapabilities = meta[CAPABILITIES_KEY];
  if (!isRecord(clientCapabilities)) {
    return invalidMeta(CAPABILITIES_KEY);
  }
  return { era: "stateless", clientCapabilities };
}

/**
 * Adds what a stateless result must carry: `resultType`, the server's identity and, for
 * discover, list and read results, caching hints.
 */
export function completeStatelessResult(
  method: string,
  result: Record<string, unknown>,
  serverInfo: { name: string; version: string },
): Record<string, unknown> {
  return {
    ...result,
    ...(CACHEABLE_METHODS.has(method) ? CACHE_HINTS : {}),
    resultType: "complete",
    _meta: { [SERVER_INFO_KEY]: serverInfo },
  };
}
