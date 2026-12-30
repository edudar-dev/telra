import assert from "node:assert/strict";
import { describe, it } from "node:test";

type CopyText = (text: string, options?: Record<string, unknown>) => Promise<boolean>;

async function loadCopyText(): Promise<CopyText> {
  const url = new URL("../../ui/scripts/core/clipboard.js", import.meta.url).href;
  return ((await import(url)) as { copyText: CopyText }).copyText;
}

/** A document whose execCommand records what was selected in the temporary field. */
function fakeClipboardDocument(execResult: boolean | Error) {
  const copied: string[] = [];
  const attached = new Set<unknown>();
  let selected = "";
  const doc = {
    activeElement: null,
    createElement: () => {
      const field = {
        value: "",
        style: {},
        setAttribute: () => {},
        select: () => {
          selected = field.value;
        },
        remove: () => attached.delete(field),
      };
      return field;
    },
    execCommand: () => {
      if (execResult instanceof Error) throw execResult;
      if (execResult) copied.push(selected);
      return execResult;
    },
  };
  const host = { appendChild: (node: unknown) => attached.add(node) };
  return { doc, host, copied, attached };
}

describe("ui/scripts/core/clipboard.js", () => {
  it("writes through the Clipboard API", async () => {
    const copyText = await loadCopyText();
    const written: string[] = [];
    const clipboard = { writeText: async (text: string) => void written.push(text) };

    assert.equal(await copyText("**raw**", { clipboard }), true);
    assert.deepEqual(written, ["**raw**"]);
  });

  it("falls back to execCommand when the Clipboard API is refused or missing", async () => {
    const copyText = await loadCopyText();
    const refused = { writeText: () => Promise.reject(new Error("denied")) };
    for (const clipboard of [refused, null]) {
      const { doc, host, copied, attached } = fakeClipboardDocument(true);
      assert.equal(await copyText("text", { clipboard, doc, host }), true);
      assert.deepEqual(copied, ["text"]);
      assert.equal(attached.size, 0);
    }
  });

  it("reports failure without throwing when nothing can copy", async () => {
    const copyText = await loadCopyText();
    for (const execResult of [false, new Error("blocked")]) {
      const { doc, host, attached } = fakeClipboardDocument(execResult);
      assert.equal(await copyText("text", { clipboard: null, doc, host }), false);
      assert.equal(attached.size, 0);
    }
    assert.equal(await copyText("text", { clipboard: null, doc: {} }), false);
  });
});
