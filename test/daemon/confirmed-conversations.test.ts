import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import { ConfirmedConversations } from "../../src/daemon/confirmed-conversations.ts";

describe("confirmed conversations", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-c-"));
  afterEach(() => {
    mock.restoreAll();
  });

  it("remembers them for the next daemon, and keeps the old list if a write fails", () => {
    try {
      const first = new ConfirmedConversations(dir);
      first.add("kept");
      first.add("dropped");
      first.delete("dropped");

      const write = fs.writeFileSync;
      mock.method(fs, "writeFileSync", (file: string) => {
        write(file, "[");
        throw new Error("ENOSPC");
      });
      first.add("lost");
      mock.restoreAll();

      const second = new ConfirmedConversations(dir);
      assert.equal(second.has("kept"), true);
      assert.equal(second.has("dropped"), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts empty when the file holds something else", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "agy-c-"));
    try {
      for (const contents of ["{}", "null", "[1]"]) {
        fs.writeFileSync(path.join(other, "conversations.json"), contents);
        assert.equal(new ConfirmedConversations(other).has("kept"), false);
      }
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});
