import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConversationArchiveWatcher } from "../../src/daemon/archive-watcher.ts";

const notFound = () => new Response(JSON.stringify({ code: "not_found" }), { status: 404 });
const present = () => new Response(JSON.stringify({ annotations: {} }), { status: 200 });

function watch(answer: () => Response, confirmed = new Set<string>()) {
  const dropped: string[] = [];
  const watcher = new ConversationArchiveWatcher({
    getConversationIds: () => ["conv"],
    onConversationArchived: (id) => {
      dropped.push(id);
    },
    confirmedConversations: confirmed,
    getLsAddress: () => "127.0.0.1:4321",
    getCsrfToken: () => "tok",
    intervalMs: 0,
    fetchImpl: async () => answer(),
  });
  return { watcher, dropped, confirmed };
}

describe("deleted conversations", () => {
  it("drops one that existed before", async () => {
    let answer = present;
    const { watcher, dropped } = watch(() => answer());
    await watcher.checkOnce();
    answer = notFound;
    await watcher.checkOnce();
    assert.deepEqual(dropped, ["conv"]);
  });

  it("drops one confirmed by an earlier daemon", async () => {
    const { watcher, dropped } = watch(notFound, new Set(["conv"]));
    await watcher.checkOnce();
    assert.deepEqual(dropped, ["conv"]);
  });

  it("keeps one it has never seen, such as an id ConversationService does not hold", async () => {
    const { watcher, dropped } = watch(notFound);
    await watcher.checkOnce();
    assert.deepEqual(dropped, []);
  });

  it("keeps one when the 404 is not a not_found answer", async () => {
    const { watcher, dropped } = watch(
      () => new Response("no such route", { status: 404 }),
      new Set(["conv"]),
    );
    await watcher.checkOnce();
    assert.deepEqual(dropped, []);
  });
});
