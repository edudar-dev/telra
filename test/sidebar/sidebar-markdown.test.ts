import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assembleSidebarHtml } from "../../src/sidebar-html.ts";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";

describe("sidebar Markdown and file links", () => {
  it("renders inline file references and file:// links as native-style chips while leaving plain code untouched", async () => {
    const html = assembleSidebarHtml();
    assert.match(html, /\.file-ref\s*\{[^}]*color:\s*var\(--file-ref-fg\)/s);
    assert.match(html, /\.file-ref\s*\{[^}]*font-family:\s*var\(--font\)/s);
    assert.match(html, /\.file-ref\s*\{[^}]*background:\s*transparent/s);
    assert.match(html, /\.file-ref\s*\{[^}]*border:\s*none/s);
    assert.match(html, /\.file-ref:hover,[\s\S]*?background:\s*var\(--bg-tertiary\)/);

    const harness = createSidebarHarness();
    await harness.answerInit();

    const md = [
      "Added 3 regression tests in `test/workers.test.ts` and updated [sidebar.html](file:///workspace/telra/ui/sidebar.html) (`ui/sidebar.html:42`).",
      "",
      "- All **14 tests** pass in `1.38s` and `foo.bar()` stays code",
      "",
      "```ts",
      "const p = `test/workers.test.ts`;",
      "```",
    ].join("\n");

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-fileref",
          workers: [
            {
              worker_id: "w-1",
              name: "test-writer",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              cwd: "/workspace/telra",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-1",
          events: [{ seq: 1, type: "assistant_chunk", text: md }],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

    const stream = harness.elementsById.get("stream") as {
      children: Array<{ className: string; innerHTML: string }>;
      listeners: Map<string, Array<(...args: unknown[]) => void>>;
    };
    const msg = stream.children[0];
    assert.equal(msg?.className, "msg-assistant md");
    const rendered = msg?.innerHTML ?? "";

    // Inline code file path resolves against worker.cwd and renders as an <a> link with TS icon
    assert.match(
      rendered,
      /<a class="file-ref" href="file:\/\/\/workspace\/telra\/test\/workers\.test\.ts" title="\/workspace\/telra\/test\/workers\.test\.ts"[^>]*>.*?TS.*?<span class="file-ref-name">workers\.test\.ts<\/span><\/a>/,
    );
    // file:// markdown link renders as an <a> link with orange HTML icon
    assert.match(
      rendered,
      /<a class="file-ref" href="file:\/\/\/workspace\/telra\/ui\/sidebar\.html" title="\/workspace\/telra\/ui\/sidebar\.html"[^>]*>.*?#e44d26.*?<span class="file-ref-name">sidebar\.html<\/span><\/a>/,
    );
    // Line suffix is preserved in both href (#L42) and visible chip label
    assert.match(
      rendered,
      /<a class="file-ref" href="file:\/\/\/workspace\/telra\/ui\/sidebar\.html#L42" title="\/workspace\/telra\/ui\/sidebar\.html:42"[^>]*>.*?<span class="file-ref-name">sidebar\.html<\/span><span class="file-ref-line">:42<\/span><\/a>/,
    );
    // Non-file inline code remains plain <code>
    assert.match(rendered, /<code>1\.38s<\/code>/);
    assert.match(rendered, /<code>foo\.bar\(\)<\/code>/);
    // Fenced code block contents are not turned into file-ref chips
    assert.match(rendered, /<pre><code>const p = `test\/workers\.test\.ts`;\n<\/code><\/pre>/);

    // Clicking a file-ref link sends ui/open-link to the host
    const clickHandlers = stream.listeners.get("click") ?? [];
    assert.ok(clickHandlers.length > 0);
    let prevented = false;
    const fakeAnchor = {
      getAttribute(name: string) {
        if (name === "data-file-href" || name === "href") {
          return "file:///workspace/telra/test/workers.test.ts";
        }
        return null;
      },
    };
    for (const fn of clickHandlers) {
      fn({
        target: {
          closest(selector: string) {
            return selector === "a.file-ref" ? fakeAnchor : null;
          },
        },
        preventDefault() {
          prevented = true;
        },
      });
    }
    assert.equal(prevented, true);
    const openLinkReq = harness.postedMessages.find(
      (m): m is { method: string; params: { url: string } } =>
        typeof m === "object" && m !== null && (m as { method?: string }).method === "ui/open-link",
    );
    assert.equal(openLinkReq?.params.url, "file:///workspace/telra/test/workers.test.ts");
  });

  it("decodes percent-encoded file:// URLs and preserves Windows drive letters without double-encoding", async () => {
    const harness = createSidebarHarness();
    await harness.answerInit({
      hostCapabilities: { openLink: {} },
      hostContext: { theme: "dark" },
    });

    const md =
      "See [app.ts](file:///workspace/My%20App/app.ts) and [win.ts](file:///C:/repo/win.ts).";
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-fileref-enc",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              cwd: "/workspace/telra",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-1",
          events: [{ seq: 1, type: "assistant_chunk", text: md }],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

    const stream = harness.elementsById.get("stream") as {
      children: Array<{ innerHTML: string }>;
    };
    const rendered = stream.children[0]?.innerHTML ?? "";
    assert.match(rendered, /href="file:\/\/\/workspace\/My%20App\/app\.ts"/);
    assert.doesNotMatch(rendered, /%2520/);
    assert.match(rendered, /href="file:\/\/\/C:\/repo\/win\.ts"/);
    assert.doesNotMatch(rendered, /C%3A/);
  });

  it("renders multi-row GFM markdown tables with file-ref chips and inline code in tbody", async () => {
    const harness = createSidebarHarness();
    await harness.answerInit({
      protocolVersion: "2026-01-26",
      hostCapabilities: {},
      hostContext: { theme: "dark" },
    });

    const md = [
      "| Suite | File | Tests | Duration |",
      "| --- | --- | --- | --- |",
      "| Theme & preset matching | `test/theme.test.ts` | 7 | `12ms` |",
      "| State machine | `test/workers.test.ts` | 5 | `480ms` |",
      "No test exceeds `600ms`.",
    ].join("\n");

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-table",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              cwd: "/workspace/telra",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-1",
          events: [{ seq: 1, type: "assistant_chunk", text: md }],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

    const stream = harness.elementsById.get("stream") as {
      children: Array<{ className: string; innerHTML: string }>;
    };
    const rendered = stream.children[0]?.innerHTML ?? "";
    assert.match(
      rendered,
      /<table><thead><tr><th>Suite<\/th><th>File<\/th><th>Tests<\/th><th>Duration<\/th><\/tr><\/thead><tbody><tr><td>Theme &amp; preset matching<\/td><td><a class="file-ref"[^>]*>.*?theme\.test\.ts.*?<\/a><\/td><td>7<\/td><td><code>12ms<\/code><\/td><\/tr><tr><td>State machine<\/td><td><a class="file-ref"[^>]*>.*?workers\.test\.ts.*?<\/a><\/td><td>5<\/td><td><code>480ms<\/code><\/td><\/tr><\/tbody><\/table>/,
    );
    assert.match(rendered, /<p>No test exceeds <code>600ms<\/code>\.<\/p>/);
  });
});
