// ---- Minimal SEP-1865 MCP Apps postMessage Bridge ----
let nextRpcId = 1;
const pendingRpc = new Map();
let hostCapabilities = {};
let hostContext = {};
let connected = false;
// Set once the host announces it is removing the view; nothing may restart afterwards.
let tornDown = false;
const METHOD_NOT_FOUND = -32601;

const handlers = {
  ontoolinput: null,
  ontoolresult: null,
  ontoolcancelled: null,
  onhostcontextchanged: null,
  onteardown: null,
};

function postMessageRaw(payload) {
  window.parent.postMessage(payload, "*");
}

function rpcRequest(method, params) {
  const id = nextRpcId++;
  return new Promise((resolve, reject) => {
    const entry = { resolve, reject, timeout: null };
    pendingRpc.set(id, entry);
    postMessageRaw({ jsonrpc: "2.0", id, method, params });
    if (tornDown) return;
    entry.timeout = setTimeout(() => {
      if (pendingRpc.has(id)) {
        pendingRpc.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }
    }, 20000);
  });
}

function rpcNotify(method, params) {
  postMessageRaw({ jsonrpc: "2.0", method, params });
}

window.addEventListener("message", (event) => {
  // Only the host may drive the sidebar. Its origin is unknown here, so match the window.
  if (event.source !== window.parent) return;
  const msg = event.data;
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

  if (msg.id !== undefined && msg.method === undefined) {
    const entry = pendingRpc.get(msg.id);
    if (!entry) return;
    pendingRpc.delete(msg.id);
    clearTimeout(entry.timeout);
    if (msg.error) {
      entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
    } else {
      entry.resolve(msg.result);
    }
    return;
  }

  if (msg.method === "ping" && msg.id !== undefined) {
    postMessageRaw({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "ui/notifications/tool-input") {
    handlers.ontoolinput?.(msg.params || {});
  } else if (msg.method === "ui/notifications/tool-result") {
    handlers.ontoolresult?.(msg.params || {});
  } else if (msg.method === "ui/notifications/tool-cancelled") {
    handlers.ontoolcancelled?.(msg.params || {});
  } else if (msg.method === "ui/notifications/host-context-changed") {
    applyHostContext(msg.params || {});
    handlers.onhostcontextchanged?.(msg.params || {});
  } else if (msg.method === "ui/resource-teardown" && msg.id !== undefined) {
    tearDown();
    postMessageRaw({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method !== undefined && msg.id !== undefined) {
    const error = { code: METHOD_NOT_FOUND, message: `Method not found: ${msg.method}` };
    postMessageRaw({ jsonrpc: "2.0", id: msg.id, error });
  }
});

// In-flight requests stay pending so that a late reply can still be acted on.
function tearDown() {
  tornDown = true;
  for (const entry of pendingRpc.values()) clearTimeout(entry.timeout);
  handlers.onteardown?.();
}

async function callServerTool(name, args) {
  const payload = args ? { ...args } : {};
  if (state.conversationId && !payload.conversation_id) {
    payload.conversation_id = state.conversationId;
  }
  return rpcRequest("tools/call", { name, arguments: payload });
}

async function sendToMain(text) {
  return rpcRequest("ui/message", {
    role: "user",
    content: [{ type: "text", text }],
  });
}
