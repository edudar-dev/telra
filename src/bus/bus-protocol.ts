// The Streamable HTTP header and status rules telra_bus applies to stateless requests.

import type { IncomingHttpHeaders } from "node:http";
import {
  INVALID_PARAMS,
  PROTOCOL_VERSION_META_KEY,
  readRequestEnvelope,
  type RequestEnvelope,
  type RpcError,
  STATELESS_PROTOCOL_VERSIONS,
} from "../mcp/mcp-protocol.ts";

const HEADER_MISMATCH = -32020;
const BAD_REQUEST = 400;
// How a header carries a value that plain ASCII cannot.
const BASE64_HEADER_VALUE = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/;

export type BusEnvelope =
  | Exclude<RequestEnvelope, { era: "rejected" }>
  | { era: "rejected"; status: number; error: RpcError };

function rejected(code: number, message: string): BusEnvelope {
  return { era: "rejected", status: BAD_REQUEST, error: { code, message } };
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  if (typeof value !== "string") return undefined;
  // Only Mcp-Name may be encoded; any other header must match the body as sent.
  const encoded = name === "Mcp-Name" ? BASE64_HEADER_VALUE.exec(value)?.[1] : undefined;
  return encoded === undefined ? value : Buffer.from(encoded, "base64").toString("utf8");
}

/** The first header that is missing or disagrees with the body, if any. */
function mismatchedHeader(
  method: string | undefined,
  params: Record<string, unknown>,
  version: string,
  headers: IncomingHttpHeaders,
): string | undefined {
  const expected: [string, unknown][] = [["MCP-Protocol-Version", version]];
  // The other headers are rules of the revisions served here, not of one refused anyway.
  const supported: readonly string[] = STATELESS_PROTOCOL_VERSIONS;
  if (supported.includes(version)) {
    expected.push(["Mcp-Method", method]);
    if (method === "tools/call") expected.push(["Mcp-Name", params.name]);
  }
  return expected.find(([name, value]) => {
    const sent = headerValue(headers, name);
    return sent === undefined || sent !== value;
  })?.[0];
}

/** `readRequestEnvelope`, plus what HTTP requires of a request's headers. */
export function readHttpEnvelope(
  method: string | undefined,
  params: Record<string, unknown>,
  headers: IncomingHttpHeaders,
): BusEnvelope {
  const envelope = readRequestEnvelope(method, params);
  if (envelope.era === "handshake") {
    const sent = headerValue(headers, "MCP-Protocol-Version");
    const supported: readonly string[] = STATELESS_PROTOCOL_VERSIONS;
    // Handshake clients send this header too, but never with a stateless revision.
    return sent !== undefined && supported.includes(sent)
      ? rejected(INVALID_PARAMS, `Missing or invalid _meta["${PROTOCOL_VERSION_META_KEY}"]`)
      : envelope;
  }
  const meta = params._meta as Record<string, unknown> | undefined;
  const version = meta?.[PROTOCOL_VERSION_META_KEY];
  // Without a version in the body there is nothing for the headers to match.
  if (typeof version === "string") {
    const name = mismatchedHeader(method, params, version, headers);
    if (name) return rejected(HEADER_MISMATCH, `Header mismatch: ${name}`);
  }
  return envelope.era === "rejected" ? { ...envelope, status: BAD_REQUEST } : envelope;
}
