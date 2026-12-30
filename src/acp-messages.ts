export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface AcpRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AcpClientOptions {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  sandbox?: boolean;
  processPerSession?: boolean;
  requestTimeoutMs?: number;
  onSessionUpdate?: (params: Record<string, unknown>) => void;
  onPermissionRequest?: (
    id: string | number,
    params: Record<string, unknown>,
  ) => Promise<{ outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }>;
  onStderr?: (line: string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export interface AcpMcpServerHttp {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface AcpPromptResult {
  stopReason?: string;
  [key: string]: unknown;
}

export class AcpJsonRpcError extends Error {
  code: number;
  data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpJsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export class AcpTimeoutError extends Error {
  code = "ACP_TIMEOUT";
  method: string;
  timeoutMs: number;

  constructor(method: string, timeoutMs: number) {
    super(`ACP request timed out after ${timeoutMs}ms: ${method}`);
    this.name = "AcpTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}
