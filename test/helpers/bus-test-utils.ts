import { LoopbackMcpServer } from "../../src/bus/loopback-mcp.ts";

export function createTestBus(): LoopbackMcpServer {
  return new LoopbackMcpServer({
    postMessage: async () => ({
      ok: true,
      delivered: "main_inbox",
      message_id: "m1",
      resolved_worker_id: "main",
      resolved_name: "main",
    }),
    spawnWorker: async () => ({
      worker_id: "w-child",
      name: "child",
      conversation_id: "conv-1",
      session_id: "s-child",
      depth: 1,
      status: "running",
      warnings: [],
    }),
    followUpWorker: async (_caller, workerId) => ({
      worker_id: workerId,
      status: "running",
      mode: "prompt",
      seq: 1,
    }),
    getWorkerResult: async (_caller, workerId) => ({
      worker_id: workerId,
      conversation_id: "conv-1",
      depth: 1,
      name: "child",
      status: "idle",
      model: "",
      thought_level: "",
      mode: "auto",
      final_message: "ok",
      modified_files: [],
      tool_summary: [],
      warnings: [],
      last_seq: 1,
      main_messages: [],
    }),
    listWorkers: async () => ({ conversation_id: "conv-1", workers: [] }),
    waitForWorkers: async () => ({ reason: "no_workers", workers: [] }),
    closeWorker: async (_caller, workerId) => ({ worker_id: workerId, status: "closed" }),
  });
}
