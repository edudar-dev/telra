// Messages from one worker to another or to `main`: delivery, queueing and completion notices.

import crypto from "node:crypto";
import type { MainInbox } from "./main-inbox.ts";
import {
  DEFAULT_MAX_AUTO_MENTION_HOPS,
  type MainInboxMessage,
  type PostMessageResult,
} from "../types.ts";
import type { WorkerActivity } from "./worker-activity.ts";
import { formatCompletionNotice, isMorePermissive } from "./worker-limits.ts";
import { dispatchAutoMentions, formatPeerSender, resolvePeerRecipient } from "./worker-mentions.ts";
import type { QueuedPeerMessage, WorkerRecord } from "./worker-record.ts";
import type { WorkerRegistry } from "./worker-registry.ts";
import type { CompletedTurn, WorkerTurns } from "./worker-turns.ts";

export interface PeerMessagesDeps {
  registry: WorkerRegistry;
  inbox: MainInbox;
  activity: WorkerActivity;
  turns: WorkerTurns;
  onMainMessage: (message: MainInboxMessage) => void;
  enableAutoMentionHandoff?: boolean;
  maxAutoMentionHops?: number;
}

export class PeerMessages {
  private deps: PeerMessagesDeps;

  constructor(deps: PeerMessagesDeps) {
    this.deps = deps;
  }

  async post(
    senderWorkerId: string,
    recipient: string,
    body: string,
    options?: { isAutoMention?: boolean; autoMentionHopCount?: number },
  ): Promise<PostMessageResult> {
    const { registry, inbox, activity, onMainMessage } = this.deps;
    const messageId = `msg-${crypto.randomUUID().slice(0, 8)}`;
    const ts = new Date().toISOString();

    const sender = registry.workers.get(senderWorkerId);
    const senderConv = sender?.conversationId ?? "";
    const resolved = resolvePeerRecipient(registry.workers, recipient, senderConv);

    if (resolved.kind === "error") {
      return {
        ok: false,
        delivered: resolved.code,
        message_id: messageId,
        ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
      };
    }

    if (resolved.kind === "main") {
      if (sender) {
        if (!options?.isAutoMention) {
          sender.messagedRecipientsThisTurn.add("main");
        }
        activity.appendEvent(sender, {
          type: "peer_message",
          sender: senderWorkerId,
          recipient: "main",
          text: body,
          status: "sent",
        });
      }
      const msg: MainInboxMessage = {
        id: messageId,
        conversation_id: senderConv,
        sender: senderWorkerId,
        ...(sender?.name && sender.name !== sender.workerId ? { sender_name: sender.name } : {}),
        body,
        ts,
      };
      inbox.add(msg);
      onMainMessage(msg);
      return {
        ok: true,
        delivered: "main_inbox",
        message_id: messageId,
        resolved_worker_id: "main",
        resolved_name: "main",
      };
    }

    const target = resolved.worker;
    // Defer the mode check until drainQueueIfIdle while mode is still being applied.
    if (sender && target.status !== "starting" && isMorePermissive(target.mode, sender.mode)) {
      const message = `Cannot message ${target.name} (${target.workerId}): its mode "${target.mode}" is more permissive than yours ("${sender.mode}"). Put it in your answer instead.`;
      if (options?.isAutoMention) {
        sender.warnings.push(message);
        activity.appendEvent(sender, { type: "warning", text: message });
      }
      return { ok: false, delivered: "recipient_more_permissive", message_id: messageId, message };
    }
    let senderEventSeq: number | undefined;
    if (sender) {
      if (!options?.isAutoMention) {
        sender.messagedRecipientsThisTurn.add(target.workerId);
      }
      const sentEvent = activity.appendEvent(sender, {
        type: "peer_message",
        sender: senderWorkerId,
        recipient: target.workerId,
        text: body,
        status: "sent",
      });
      senderEventSeq = sentEvent.seq;
    }

    const delivered = this.deliver(
      target,
      {
        sender: senderWorkerId,
        senderMode: sender?.mode,
        senderEventSeq,
        body,
        ts,
        autoMentionHopCount: options?.autoMentionHopCount,
      },
      `peer-${messageId}`,
    );
    return {
      ok: true,
      delivered,
      message_id: messageId,
      resolved_worker_id: target.workerId,
      resolved_name: target.name,
    };
  }

  /** Sends what a finished turn mentions, starts the next queued message, tells the parent. */
  turnCompleted(worker: WorkerRecord, turn: CompletedTurn): void {
    const { registry, activity, enableAutoMentionHandoff, maxAutoMentionHops } = this.deps;
    if (turn.stopReason !== "cancelled" && enableAutoMentionHandoff !== false) {
      dispatchAutoMentions({
        workers: registry.workers,
        worker,
        turnText: turn.text,
        messagedThisTurn: turn.messagedRecipients,
        maxHops: maxAutoMentionHops ?? DEFAULT_MAX_AUTO_MENTION_HOPS,
        appendEvent: (w, ev) => activity.appendEvent(w, ev),
        postMessage: (senderId, recipient, body, opts) =>
          this.post(senderId, recipient, body, opts),
      });
    }
    this.drainQueueIfIdle(worker);
    if (turn.stopReason !== "cancelled") this.notifyParentOfFinishedTurn(worker);
  }

  drainQueueIfIdle(worker: WorkerRecord): void {
    if (
      worker.status === "closed" ||
      worker.status === "starting" ||
      worker.inFlightPrompts > 0 ||
      worker.pendingPermissions.size > 0 ||
      worker.peerQueue.length === 0
    ) {
      return;
    }
    const next = worker.peerQueue.shift();
    if (!next) return;
    // The recipient's mode may have been raised while the message waited.
    if (next.senderMode !== undefined && isMorePermissive(worker.mode, next.senderMode)) {
      this.block(worker, next, "this worker is now more permissive than its sender");
      this.drainQueueIfIdle(worker);
      return;
    }
    this.start(worker, next, `peer-${crypto.randomUUID().slice(0, 8)}`);
  }

  /** Discards the worker's queued messages, telling both ends that `reason` stopped them. */
  blockQueued(worker: WorkerRecord, reason: string): void {
    for (const message of worker.peerQueue.splice(0)) {
      this.block(worker, message, reason);
    }
  }

  private block(worker: WorkerRecord, message: QueuedPeerMessage, reason: string): void {
    const warning = `Dropped a queued message from ${message.sender}: ${reason}.`;
    worker.warnings.push(warning);
    this.deps.activity.appendEvent(worker, { type: "warning", text: warning });
    this.updatePeerMessageStatus(worker, message.recipientEventSeq, "blocked");
    this.updatePeerMessageStatus(
      this.deps.registry.workers.get(message.sender),
      message.senderEventSeq,
      "blocked",
    );
  }

  /** A child that may not message its parent still has to be able to say it is done. */
  notifyParentOfFinishedTurn(child: WorkerRecord): void {
    if (child.inFlightPrompts > 0 || !child.parentWorkerId) return;
    const parent = this.deps.registry.workers.get(child.parentWorkerId);
    if (!parent || parent.status === "closed" || !isMorePermissive(parent.mode, child.mode)) {
      return;
    }
    // Only the latest notice about a child is worth a turn.
    const superseded = parent.peerQueue.filter(
      (queued) => queued.isNotice && queued.sender === child.workerId,
    );
    parent.peerQueue = parent.peerQueue.filter((queued) => !superseded.includes(queued));
    for (const notice of superseded) {
      this.updatePeerMessageStatus(parent, notice.recipientEventSeq, "dropped");
    }
    this.deliver(
      parent,
      {
        sender: child.workerId,
        body: formatCompletionNotice(child),
        ts: new Date().toISOString(),
        autoMentionHopCount: child.autoMentionHopCount,
        isNotice: true,
      },
      `notice-${crypto.randomUUID().slice(0, 8)}`,
    );
  }

  /** Starts the message's turn now if the target is free, and queues it otherwise. */
  private deliver(
    target: WorkerRecord,
    message: QueuedPeerMessage,
    promptId: string,
  ): "immediate" | "queued" {
    if (
      target.inFlightPrompts === 0 &&
      target.pendingPermissions.size === 0 &&
      target.status !== "closed" &&
      target.status !== "starting"
    ) {
      this.start(target, message, promptId);
      return "immediate";
    }
    const queuedEvent = this.deps.activity.appendEvent(target, {
      type: "peer_message",
      sender: message.sender,
      recipient: target.workerId,
      text: message.body,
      status: "queued",
    });
    target.peerQueue.push({ ...message, recipientEventSeq: queuedEvent.seq });
    return "queued";
  }

  private updatePeerMessageStatus(
    worker: WorkerRecord | undefined,
    targetSeq: number | undefined,
    status: "delivered" | "received" | "blocked" | "dropped",
  ): void {
    if (!worker || worker.status === "closed" || targetSeq === undefined) {
      return;
    }
    const target = worker.events.find((e) => e.seq === targetSeq);
    if (target?.type !== "peer_message" || target.status === status) {
      return;
    }
    target.status = status;
    this.deps.activity.appendEvent(worker, {
      type: "peer_message_updated",
      target_seq: targetSeq,
      status,
    });
  }

  private start(target: WorkerRecord, message: QueuedPeerMessage, promptId: string): void {
    const { registry, activity, turns } = this.deps;
    if (message.recipientEventSeq !== undefined) {
      this.updatePeerMessageStatus(target, message.recipientEventSeq, "received");
    } else {
      activity.appendEvent(target, {
        type: "peer_message",
        sender: message.sender,
        recipient: target.workerId,
        text: message.body,
        status: "received",
      });
    }
    this.updatePeerMessageStatus(
      registry.workers.get(message.sender),
      message.senderEventSeq,
      "delivered",
    );
    const text = message.isNotice
      ? message.body
      : `[Message from ${formatPeerSender(registry.workers, message.sender)}]\n${message.body}`;
    turns.dispatch(target, text, promptId, {
      isPeerDelivery: true,
      autoMentionHopCount: message.autoMentionHopCount,
    });
  }
}
