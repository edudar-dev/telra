// Reattaching a worker to its agent session when no process holds it.

import { readChoices } from "../acp/session-choices.ts";
import type { AcpClient } from "../acp/acp-client.ts";
import type { AcpMcpServerHttp } from "../acp/acp-messages.ts";
import type { LoopbackMcpServer } from "../bus/loopback-mcp.ts";
import type { WorkerActivity } from "./worker-activity.ts";
import { applyOrderedConfig } from "./worker-config.ts";
import type { WorkerRecord } from "./worker-record.ts";
import { assertWorkerOpen, type WorkerRegistry } from "./worker-registry.ts";

export interface SessionResumeDeps {
  acp: AcpClient;
  registry: WorkerRegistry;
  activity: WorkerActivity;
  loopbackMcp: () => LoopbackMcpServer | null;
}

export class SessionResume {
  private deps: SessionResumeDeps;
  private inProgress = new Map<string, Promise<void>>();

  constructor(deps: SessionResumeDeps) {
    this.deps = deps;
  }

  /** Callers that arrive while the session is being resumed share that attempt. */
  resume(worker: WorkerRecord): Promise<void> {
    let attempt = this.inProgress.get(worker.workerId);
    if (!attempt) {
      attempt = this.attach(worker).finally(() => this.inProgress.delete(worker.workerId));
      this.inProgress.set(worker.workerId, attempt);
    }
    return attempt;
  }

  private async attach(worker: WorkerRecord): Promise<void> {
    const { acp, registry, activity, loopbackMcp } = this.deps;
    await acp.ensureStarted();
    const { pid } = acp;

    const mcpServers: AcpMcpServerHttp[] = [];
    const bus = loopbackMcp();
    // The session's history calls the tools by this name, so it must not change.
    if (bus && worker.busServerName) {
      const token = bus.registerWorker(worker.workerId);
      mcpServers.push({
        type: "http",
        name: worker.busServerName,
        url: bus.url,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }],
      });
    }

    let attached = false;
    try {
      const response = await acp.resumeSession({
        sessionId: worker.sessionId,
        cwd: worker.cwd,
        mcpServers,
      });
      attached = true;
      assertWorkerOpen(worker);
      worker.choices = readChoices(response).choices;
      // A mode that cannot be set again fails the resume: the default may allow more.
      await applyOrderedConfig({ acp, registry, activity }, worker, {
        model: worker.model,
        thought_level: worker.thoughtLevel,
        mode: worker.mode,
      });
      assertWorkerOpen(worker);
      // Failing to set the model or thought level is only a warning, even when the
      // cause is that the process died, so check that the session is still held.
      if (acp.pid !== pid) throw new Error("ACP process exited while resuming the session");
    } catch (err) {
      bus?.unregisterWorker(worker.workerId);
      if (attached && acp.pid === pid) acp.closeSession(worker.sessionId);
      throw err;
    }
    worker.detached = false;
  }
}
