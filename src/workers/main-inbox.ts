// Messages to `main`, and which of them a wait has already delivered.

import {
  normalizeConversationId,
  type AckMainMessagesResult,
  type MainInboxMessage,
} from "../types.ts";

export class MainInbox {
  private items: MainInboxMessage[] = [];
  private deliveredIds = new Set<string>();
  private onChange: () => void;

  constructor(onChange: () => void = () => {}) {
    this.onChange = onChange;
  }

  /** Oldest first. */
  get messages(): readonly MainInboxMessage[] {
    return this.items;
  }

  get waiterDeliveredIds(): ReadonlySet<string> {
    return this.deliveredIds;
  }

  /** Puts back what an earlier daemon saved. */
  restore(messages: readonly MainInboxMessage[], deliveredIds: readonly string[]): void {
    this.items = [...messages];
    this.deliveredIds = new Set(deliveredIds);
  }

  add(message: MainInboxMessage): void {
    this.items.push(message);
    this.onChange();
  }

  markDeliveredToWaiter(messageId: string): void {
    this.deliveredIds.add(messageId);
    this.onChange();
  }

  hasUndelivered(): boolean {
    return this.items.some((message) => !this.deliveredIds.has(message.id));
  }

  /** All messages, or one conversation's; `clear` removes those returned. */
  read(clear: boolean, conversationId?: string): MainInboxMessage[] {
    if (conversationId !== undefined) {
      const scope = normalizeConversationId(conversationId);
      const matching = this.items.filter((m) => m.conversation_id === scope);
      if (clear) {
        for (const m of matching) this.deliveredIds.delete(m.id);
        this.items = this.items.filter((m) => m.conversation_id !== scope);
        this.onChange();
      }
      return matching;
    }
    const msgs = [...this.items];
    if (clear) {
      this.items = [];
      this.deliveredIds.clear();
      this.onChange();
    }
    return msgs;
  }

  ack(messageIds: string[], conversationId?: string): AckMainMessagesResult {
    const scope = normalizeConversationId(conversationId);
    const idSet = new Set(
      messageIds
        .filter((id) => typeof id === "string" && id.trim().length > 0)
        .map((id) => id.trim()),
    );
    const ackedIds: string[] = [];
    if (idSet.size > 0) {
      const remainingInbox: MainInboxMessage[] = [];
      for (const msg of this.items) {
        if (msg.conversation_id === scope && idSet.has(msg.id)) {
          ackedIds.push(msg.id);
          this.deliveredIds.delete(msg.id);
        } else {
          remainingInbox.push(msg);
        }
      }
      this.items = remainingInbox;
      this.onChange();
    }
    const remaining = this.items.filter((m) => m.conversation_id === scope).length;
    return { acked_ids: ackedIds, remaining };
  }

  /** Returns how many of the conversation's messages were removed. */
  removeConversation(scope: string): number {
    const previousLength = this.items.length;
    this.read(true, scope);
    return previousLength - this.items.length;
  }
}
