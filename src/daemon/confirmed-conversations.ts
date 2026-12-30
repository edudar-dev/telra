// The conversations ConversationService has answered for, kept across daemons.

import fs from "node:fs";
import path from "node:path";
import { writeJson } from "./file-worker-store.ts";
import { checkedConversationIds } from "./saved-shapes.ts";

export class ConfirmedConversations {
  private filePath: string;
  private ids: Set<string>;

  constructor(stateDir: string) {
    this.filePath = path.join(stateDir, "conversations.json");
    this.ids = new Set(this.read());
  }

  has(conversationId: string): boolean {
    return this.ids.has(conversationId);
  }

  add(conversationId: string): void {
    if (this.ids.has(conversationId)) return;
    this.ids.add(conversationId);
    this.write();
  }

  delete(conversationId: string): void {
    if (this.ids.delete(conversationId)) this.write();
  }

  private read(): string[] {
    try {
      return checkedConversationIds(JSON.parse(fs.readFileSync(this.filePath, "utf8")));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        process.stderr.write(`Could not read ${this.filePath}: ${err}\n`);
      }
      return [];
    }
  }

  private write(): void {
    try {
      writeJson(this.filePath, [...this.ids]);
    } catch (err) {
      // Only deleted conversations depend on it, and the next one confirmed writes it all.
      process.stderr.write(`Could not write ${this.filePath}: ${err}\n`);
    }
  }
}
