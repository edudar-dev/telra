import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assembleSidebarHtml } from "../src/sidebar-html.ts";
import { createSidebarHarness } from "./helpers/sidebar-harness.ts";

describe("sidebar stream rendering, file refs, permissions & fonts", () => {
  it("styles peer messages by lifecycle status and shows agent names with IDs only on duplicates", async () => {
    const html = assembleSidebarHtml();
    assert.doesNotMatch(html, /\.msg-card\.peer\s*\{[^}]*var\(--accent-bg\)/s);
    assert.match(html, /\.msg-card\.peer\.peer-queued\s*\{[^}]*var\(--warning-bg\)/s);
    assert.match(html, /\.msg-card\.peer\.peer-delivered\s*\{[^}]*var\(--success-bg\)/s);

    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: { hostCapabilities: { serverTools: {} }, hostContext: { theme: "dark" } },
    });
    await new Promise((r) => setImmediate(r));

    const sendWorkersAndEvents = (
      workers: Array<Record<string, unknown>>,
      events: Array<Record<string, unknown>>,
      nextSeq: number,
    ) => {
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          structuredContent: {
            conversation_id: "conv-peer",
            workers,
            active_worker_id: "w-1",
            events,
            pending_permissions: [],
            next_seq: nextSeq,
          },
        },
      });
    };

    // Unique names: show agent names without IDs
    sendWorkersAndEvents(
      [
        {
          worker_id: "w-1",
          name: "test-writer",
          status: "idle",
          model: "gemini-neon",
          thought_level: "medium",
          mode: "auto",
          last_seq: 3,
        },
        {
          worker_id: "w-2",
          name: "perf-profiler",
          status: "running",
          model: "gemini-carbon",
          thought_level: "medium",
          mode: "auto",
          last_seq: 1,
        },
      ],
      [
        {
          seq: 1,
          type: "peer_message",
          sender: "w-1",
          recipient: "w-2",
          status: "sent",
          text: "first",
        },
        {
          seq: 2,
          type: "peer_message",
          sender: "w-2",
          recipient: "w-1",
          status: "queued",
          text: "second",
        },
        {
          seq: 3,
          type: "peer_message",
          sender: "w-2",
          recipient: "w-1",
          status: "delivered",
          text: "third",
        },
      ],
      3,
    );

    const stream = harness.elementsById.get("stream") as {
      children: Array<{ children: Array<{ className: string; innerHTML: string }> }>;
    };
    const cards1 = stream.children[0]?.children ?? [];
    assert.equal(cards1.length, 3);
    assert.equal(cards1[0]?.className, "msg-card peer peer-sent");
    assert.match(cards1[0]?.innerHTML ?? "", /test-writer → perf-profiler/);
    assert.doesNotMatch(cards1[0]?.innerHTML ?? "", /w-1|w-2/);
    assert.equal(cards1[1]?.className, "msg-card peer peer-queued");
    assert.match(cards1[1]?.innerHTML ?? "", /perf-profiler → test-writer/);
    assert.equal(cards1[2]?.className, "msg-card peer peer-delivered");

    // Duplicate name added for "test-writer": append IDs only for duplicated names
    sendWorkersAndEvents(
      [
        {
          worker_id: "w-1",
          name: "test-writer",
          status: "idle",
          model: "gemini-neon",
          thought_level: "medium",
          mode: "auto",
          last_seq: 3,
        },
        {
          worker_id: "w-2",
          name: "perf-profiler",
          status: "running",
          model: "gemini-carbon",
          thought_level: "medium",
          mode: "auto",
          last_seq: 1,
        },
        {
          worker_id: "w-3",
          name: "test-writer",
          status: "idle",
          model: "gemini-neon",
          thought_level: "medium",
          mode: "auto",
          last_seq: 1,
        },
      ],
      [],
      3,
    );

    const cards2 = stream.children[0]?.children ?? [];
    assert.match(cards2[0]?.innerHTML ?? "", /test-writer \(w-1\) → perf-profiler/);
    assert.doesNotMatch(cards2[0]?.innerHTML ?? "", /perf-profiler \(w-2\)/);
  });

  it("renders inline file references and file:// links as native-style chips while leaving plain code untouched", async () => {
    const html = assembleSidebarHtml();
    assert.match(html, /\.file-ref\s*\{[^}]*color:\s*var\(--file-ref-fg\)/s);
    assert.match(html, /\.file-ref\s*\{[^}]*font-family:\s*var\(--font\)/s);
    assert.match(html, /\.file-ref\s*\{[^}]*background:\s*transparent/s);
    assert.match(html, /\.file-ref\s*\{[^}]*border:\s*none/s);
    assert.match(html, /\.file-ref:hover,[\s\S]*?background:\s*var\(--bg-tertiary\)/);

    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: { hostCapabilities: { serverTools: {} }, hostContext: { theme: "dark" } },
    });
    await new Promise((r) => setImmediate(r));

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
      children: Array<{ children: Array<{ className: string; innerHTML: string }> }>;
      listeners: Map<string, Array<(...args: unknown[]) => void>>;
    };
    const msg = stream.children[0]?.children[0];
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
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: { hostCapabilities: { openLink: {} }, hostContext: { theme: "dark" } },
    });
    await new Promise((r) => setImmediate(r));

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
      children: Array<{ children: Array<{ innerHTML: string }> }>;
    };
    const rendered = stream.children[0]?.children[0]?.innerHTML ?? "";
    assert.match(rendered, /href="file:\/\/\/workspace\/My%20App\/app\.ts"/);
    assert.doesNotMatch(rendered, /%2520/);
    assert.match(rendered, /href="file:\/\/\/C:\/repo\/win\.ts"/);
    assert.doesNotMatch(rendered, /C%3A/);
  });

  it("renders all 4 CLI permission modes matching the app style without 'From settings'", async () => {
    const html = assembleSidebarHtml();
    assert.doesNotMatch(html, /From settings/);
    assert.match(html, /\.perm-opt\.selected\s*\{[^}]*background:\s*transparent/s);
    assert.match(html, /\.perm-opt\s*\{[^}]*border:\s*none/s);
    assert.match(html, /\.composer-actions\s*\{[^}]*position:\s*relative/s);
    assert.doesNotMatch(html, /\.config-bar\s*\{[^}]*position:\s*relative/s);
    assert.match(html, /\.perm-popover\s*\{[^}]*max-width:\s*100%/s);

    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: {
        protocolVersion: "2026-01-26",
        hostCapabilities: {},
        hostContext: { theme: "dark" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-perms",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-1",
          events: [],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

    const permPickerBtn = harness.elementsById.get("permPickerBtn") as {
      listeners: Map<string, Array<(...args: unknown[]) => void>>;
    };
    const permPopover = harness.elementsById.get("permPopover") as {
      classList: { contains: (c: string) => boolean };
      children: Array<{
        className: string;
        innerHTML: string;
        onclick?: (e: { stopPropagation: () => void }) => void;
      }>;
    };

    for (const fn of permPickerBtn.listeners.get("click") ?? []) {
      fn({ stopPropagation() {} });
    }
    assert.equal(permPopover.classList.contains("open"), true);
    assert.equal(permPopover.children.length, 4);

    const labels = permPopover.children.map((c) => {
      const m = c.innerHTML.match(/<span class="perm-opt-title">([^<]+)<\/span>/);
      return m?.[1];
    });
    assert.deepEqual(labels, ["Request Review", "Accept Edits", "Auto", "Turbo"]);

    // Auto (index 2) is selected with checkmark; no "From settings" badge anywhere
    assert.equal(permPopover.children[2]?.className, "perm-opt selected");
    assert.match(permPopover.children[2]?.innerHTML ?? "", /popover-check/);
    for (const row of permPopover.children) {
      assert.doesNotMatch(row.innerHTML, /From settings/);
    }

    // Selecting Turbo sends mode: "always-proceed" (not "accept-edits")
    permPopover.children[3]?.onclick?.({ stopPropagation() {} });
    assert.equal(permPopover.classList.contains("open"), false);
    const setCfgReq = harness.postedMessages.find(
      (m): m is { method: string; params: { name: string; arguments: { mode?: string } } } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "tools/call" &&
        (m as { params?: { name?: string } }).params?.name === "set_worker_config",
    );
    assert.equal(setCfgReq?.params.arguments.mode, "always-proceed");
  });

  it("keeps the previously applied mode selected and shows an error toast when the sidebar mode change is rejected", async () => {
    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: { hostContext: {} },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-mode-reject",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 1,
            },
          ],
          active_worker_id: "w-1",
          events: [],
          pending_permissions: [],
          next_seq: 1,
        },
      },
    });

    const permPickerBtn = harness.elementsById.get("permPickerBtn") as {
      title: string;
      listeners: Map<string, Array<(...args: unknown[]) => void>>;
    };
    const permPopover = harness.elementsById.get("permPopover") as {
      children: Array<{
        className: string;
        onclick?: (e: { stopPropagation: () => void }) => void;
      }>;
    };
    const toast = harness.elementsById.get("toast") as { textContent: string };

    const openPermPopover = () => {
      permPopover.children.length = 0;
      for (const fn of permPickerBtn.listeners.get("click") ?? []) {
        fn({ stopPropagation() {} });
      }
    };

    // Initial applied mode is Auto
    assert.equal(permPickerBtn.title, "Local Permissions: Auto");
    openPermPopover();
    assert.equal(permPopover.children[2]?.className, "perm-opt selected");

    // Attempt to switch to Turbo (always-proceed) and reject it from the backend
    permPopover.children[3]?.onclick?.({ stopPropagation() {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const setCfgReq = harness.postedMessages.find(
      (
        m,
      ): m is {
        id: number;
        method: string;
        params: { name: string; arguments: { mode?: string } };
      } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "tools/call" &&
        (m as { params?: { name?: string } }).params?.name === "set_worker_config",
    );
    assert.ok(setCfgReq);
    assert.equal(setCfgReq.params.arguments.mode, "always-proceed");

    const errorText = JSON.stringify({
      error: { code: "MODE_SET_FAILED", message: 'Failed to set mode="always-proceed": rejected' },
    });
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: setCfgReq.id,
      result: {
        isError: true,
        content: [{ type: "text", text: errorText }],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(toast.textContent, errorText);
    assert.equal(permPickerBtn.title, "Local Permissions: Auto");
    openPermPopover();
    assert.equal(permPopover.children[2]?.className, "perm-opt selected");
    assert.notEqual(permPopover.children[3]?.className, "perm-opt selected");
  });

  it("derives inline code accent and file-ref color from host SEP-1865 tokens and binds typography variables", () => {
    const html = assembleSidebarHtml();
    assert.match(
      html,
      /--code-fg:\s*var\(--color-text-code,\s*color-mix\(in oklab,\s*var\(--accent\)/,
    );
    assert.match(html, /--file-ref-fg:\s*var\(--color-text-link,\s*var\(--color-text-info,/);
    assert.match(html, /--text-md:\s*var\(--font-text-md-size,/);
    assert.match(html, /--text-md-lh:\s*var\(--font-text-md-line-height,/);
    assert.match(html, /--fw-semibold:\s*var\(--font-weight-semibold,/);
    assert.match(
      html,
      /\.msg-card\.user\s*\{[^}]*align-self:\s*flex-end[^}]*border-radius:\s*18px/s,
    );
    assert.match(html, /function ensureWebFonts\(/);
    assert.match(html, /--font:\s*var\(--font-sans,\s*"Google Sans"/);
    assert.match(html, /--mono:\s*var\(--font-mono,\s*"Google Sans Code"/);
  });

  it("manages #telra-web-fonts dynamically across host fonts and variable updates", async () => {
    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);

    const getFontLinks = () => harness.headChildren.filter((c) => c.id === "telra-web-fonts");
    const sendContext = (hostContext: Record<string, unknown>) => {
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: hostContext,
      });
    };

    // Default init without host font CSS or variables loads Google Sans + Google Sans Code
    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: {
        hostCapabilities: {},
        hostContext: { theme: "dark", styles: { variables: {} } },
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(getFontLinks().length, 1);
    const initialHref = String(
      (getFontLinks()[0] as { getAttribute: (k: string) => string }).getAttribute("href"),
    );
    assert.match(initialHref, /^https:\/\/fonts\.googleapis\.com\/css2\?/);
    const initialParams = new URL(initialHref).searchParams.getAll("family");
    assert.deepEqual(initialParams, [
      "Google Sans:wght@400;500;600;700",
      "Google Sans Code:wght@400;500;600",
    ]);

    // Whitespace-only and non-string font variables still fall back to defaults
    sendContext({
      styles: { variables: { "--font-sans": "   ", "--font-mono": 42 } },
    });
    assert.equal(getFontLinks().length, 1);
    const fallbackHref = String(
      (getFontLinks()[0] as { getAttribute: (k: string) => string }).getAttribute("href"),
    );
    assert.deepEqual(new URL(fallbackHref).searchParams.getAll("family"), [
      "Google Sans:wght@400;500;600;700",
      "Google Sans Code:wght@400;500;600",
    ]);

    // "Google Sans Flex" loads Google Sans Flex (not Google Sans) in place without duplicating
    sendContext({
      styles: {
        variables: {
          "--font-sans": '"Google Sans Flex", system-ui',
          "--font-mono": '"JetBrains Mono", monospace',
        },
      },
    });
    assert.equal(getFontLinks().length, 1);
    const flexHref = String(
      (getFontLinks()[0] as { getAttribute: (k: string) => string }).getAttribute("href"),
    );
    assert.deepEqual(new URL(flexHref).searchParams.getAll("family"), [
      "Google Sans Flex:wght@400;500;600;700",
    ]);

    // Exact "Inter" matches, while "Inter Tight" does not
    sendContext({
      styles: {
        variables: {
          "--font-sans": '"Inter", sans-serif',
          "--font-mono": '"Menlo", monospace',
        },
      },
    });
    assert.equal(getFontLinks().length, 1);
    const interHref = String(
      (getFontLinks()[0] as { getAttribute: (k: string) => string }).getAttribute("href"),
    );
    assert.deepEqual(new URL(interHref).searchParams.getAll("family"), [
      "Inter:wght@400;500;600;700",
    ]);

    sendContext({
      styles: {
        variables: {
          "--font-sans": '"Inter Tight", sans-serif',
          "--font-mono": '"Menlo", monospace',
        },
      },
    });
    assert.equal(getFontLinks().length, 0);

    // Re-adding default styles creates #telra-web-fonts, and adding host CSS fonts removes it
    sendContext({ styles: { variables: {} } });
    assert.equal(getFontLinks().length, 1);
    sendContext({
      styles: {
        css: { fonts: "@font-face { font-family: 'Host'; src: local('Arial'); }" },
      },
    });
    assert.equal(getFontLinks().length, 0);
  });

  it("renders multi-row GFM markdown tables with file-ref chips and inline code in tbody", async () => {
    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: {
        protocolVersion: "2026-01-26",
        hostCapabilities: {},
        hostContext: { theme: "dark" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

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
      children: Array<{ children: Array<{ className: string; innerHTML: string }> }>;
    };
    const rendered = stream.children[0]?.children[0]?.innerHTML ?? "";
    assert.match(
      rendered,
      /<table><thead><tr><th>Suite<\/th><th>File<\/th><th>Tests<\/th><th>Duration<\/th><\/tr><\/thead><tbody><tr><td>Theme &amp; preset matching<\/td><td><a class="file-ref"[^>]*>.*?theme\.test\.ts.*?<\/a><\/td><td>7<\/td><td><code>12ms<\/code><\/td><\/tr><tr><td>State machine<\/td><td><a class="file-ref"[^>]*>.*?workers\.test\.ts.*?<\/a><\/td><td>5<\/td><td><code>480ms<\/code><\/td><\/tr><\/tbody><\/table>/,
    );
    assert.match(rendered, /<p>No test exceeds <code>600ms<\/code>\.<\/p>/);
  });

  it("updates existing tool rows in place by tool_call_id while preserving order and fallback keys", async () => {
    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: { hostCapabilities: { serverTools: {} }, hostContext: { theme: "dark" } },
    });
    await new Promise((r) => setImmediate(r));

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-tool-dedupe",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "running",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 6,
            },
          ],
          active_worker_id: "w-1",
          events: [
            {
              seq: 1,
              ts: "2026-12-27T12:00:00.000Z",
              type: "tool_call",
              tool_call_id: "tc-1",
              title: "rolane as reviewer submit-review --dry-run",
              status: "in_progress",
              raw_input: { cmd: "submit-review" },
            },
            {
              seq: 2,
              ts: "2026-12-27T12:00:00.200Z",
              type: "tool_call",
              tool_call_id: "tc-2",
              title: "rolane status",
              status: "completed",
            },
            {
              // Interleaved update omits a richer title (falls back to tool_call_id)
              seq: 3,
              ts: "2026-12-27T12:00:01.000Z",
              type: "tool_call_update",
              tool_call_id: "tc-1",
              title: "tc-1",
              status: "completed",
              raw_output: { ok: true },
            },
            {
              // Missing tool_call_id events should remain distinct
              seq: 4,
              ts: "2026-12-27T12:00:02.000Z",
              type: "tool_call",
              tool_call_id: "",
              title: "anonymous step A",
              status: "in_progress",
            },
            {
              seq: 5,
              ts: "2026-12-27T12:00:03.000Z",
              type: "tool_call_update",
              tool_call_id: "",
              title: "anonymous step B",
              status: "completed",
            },
          ],
          pending_permissions: [],
          next_seq: 5,
        },
      },
    });

    const stream = harness.elementsById.get("stream") as {
      children: Array<{
        children: Array<{
          className: string;
          children: Array<{
            children: Array<{ className: string; innerHTML: string }>;
          }>;
        }>;
      }>;
    };
    const rootChildren = stream.children[0]?.children ?? [];
    assert.equal(rootChildren.length, 1);
    const workGroupBody = rootChildren[0]?.children[1];
    const rows = workGroupBody?.children ?? [];
    assert.equal(rows.length, 4);

    // Row 0: tc-1 updated in place with preserved title, 1s completed, and raw_output
    assert.match(rows[0]?.innerHTML ?? "", /rolane as reviewer submit-review --dry-run/);
    assert.match(rows[0]?.innerHTML ?? "", /<span class="tool-timer">1s<\/span>/);
    assert.match(rows[0]?.innerHTML ?? "", /<span class="tool-status">completed<\/span>/);
    assert.match(rows[0]?.innerHTML ?? "", /&quot;ok&quot;: true/);
    assert.doesNotMatch(rows[0]?.innerHTML ?? "", /in_progress/);

    // Row 1: interleaved tc-2 stays second
    assert.match(rows[1]?.innerHTML ?? "", /rolane status/);

    // Rows 2-3: empty tool_call_id events are not collapsed
    assert.match(rows[2]?.innerHTML ?? "", /anonymous step A/);
    assert.match(rows[3]?.innerHTML ?? "", /anonymous step B/);

    // Update arriving after an assistant_chunk updates the earlier row without creating an empty work group
    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-tool-dedupe",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 7,
            },
          ],
          active_worker_id: "w-1",
          events: [
            { seq: 6, ts: "2026-12-27T12:00:04.000Z", type: "assistant_chunk", text: "Done." },
            {
              seq: 7,
              ts: "2026-12-27T12:00:05.000Z",
              type: "tool_call_update",
              tool_call_id: "tc-2",
              title: "rolane status",
              status: "failed",
            },
          ],
          pending_permissions: [],
          next_seq: 7,
        },
      },
    });

    const updatedRoot = stream.children[0]?.children ?? [];
    assert.equal(updatedRoot.length, 2); // work-group + assistant message (no empty trailing work-group)
    assert.equal(updatedRoot[1]?.className, "msg-assistant md");
    const updatedRows = updatedRoot[0]?.children[1]?.children ?? [];
    assert.equal(updatedRows.length, 4);
    assert.match(updatedRows[1]?.innerHTML ?? "", /<span class="tool-status">failed<\/span>/);
  });

  it("preserves raw_input when a tool_call_update omits raw_output", async () => {
    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: { hostCapabilities: { serverTools: {} }, hostContext: { theme: "dark" } },
    });
    await new Promise((r) => setImmediate(r));

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-tool-input",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "idle",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 2,
            },
          ],
          active_worker_id: "w-1",
          events: [
            {
              seq: 1,
              ts: "2026-12-27T12:00:00.000Z",
              type: "tool_call",
              tool_call_id: "tc-inp",
              title: "run check",
              status: "in_progress",
              raw_input: { command: "npm test" },
            },
            {
              seq: 2,
              ts: "2026-12-27T12:00:02.000Z",
              type: "tool_call_update",
              tool_call_id: "tc-inp",
              title: "run check",
              status: "completed",
            },
          ],
          pending_permissions: [],
          next_seq: 2,
        },
      },
    });

    const stream = harness.elementsById.get("stream") as {
      children: Array<{
        children: Array<{
          children: Array<{
            children: Array<{ innerHTML: string }>;
          }>;
        }>;
      }>;
    };
    const rows = stream.children[0]?.children[0]?.children[1]?.children ?? [];
    assert.equal(rows.length, 1);
    assert.match(rows[0]?.innerHTML ?? "", /<span class="tool-status">completed<\/span>/);
    assert.match(rows[0]?.innerHTML ?? "", /npm test/);
  });

  it("does not split active thought or assistant blocks when updating an existing tool row in place", async () => {
    const harness = createSidebarHarness();
    const initReq = harness.postedMessages.find(
      (m): m is { id: number; method: string } =>
        typeof m === "object" &&
        m !== null &&
        (m as { method?: string }).method === "ui/initialize",
    );
    assert.ok(initReq);

    harness.sendFromHost({
      jsonrpc: "2.0",
      id: initReq.id,
      result: { hostCapabilities: { serverTools: {} }, hostContext: { theme: "dark" } },
    });
    await new Promise((r) => setImmediate(r));

    harness.sendFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          conversation_id: "conv-tool-no-split",
          workers: [
            {
              worker_id: "w-1",
              name: "worker-1",
              status: "running",
              model: "gemini-neon",
              thought_level: "medium",
              mode: "auto",
              last_seq: 8,
            },
          ],
          active_worker_id: "w-1",
          events: [
            {
              seq: 1,
              ts: "2026-12-27T12:00:00.000Z",
              type: "tool_call",
              tool_call_id: "tc-a",
              title: "run alpha",
              status: "in_progress",
            },
            {
              seq: 2,
              ts: "2026-12-27T12:00:00.500Z",
              type: "tool_call",
              tool_call_id: "tc-b",
              title: "run beta",
              status: "in_progress",
            },
            {
              seq: 3,
              ts: "2026-12-27T12:00:01.000Z",
              type: "thought_chunk",
              text: "Checking ",
            },
            {
              seq: 4,
              ts: "2026-12-27T12:00:01.200Z",
              type: "tool_call_update",
              tool_call_id: "tc-a",
              title: "run alpha",
              status: "completed",
            },
            {
              seq: 5,
              ts: "2026-12-27T12:00:01.500Z",
              type: "thought_chunk",
              text: "results.",
            },
            {
              seq: 6,
              ts: "2026-12-27T12:00:02.000Z",
              type: "assistant_chunk",
              text: "First part ",
            },
            {
              seq: 7,
              ts: "2026-12-27T12:00:02.500Z",
              type: "tool_call_update",
              tool_call_id: "tc-b",
              title: "run beta",
              status: "completed",
            },
            {
              seq: 8,
              ts: "2026-12-27T12:00:03.000Z",
              type: "assistant_chunk",
              text: "second part.",
            },
          ],
          pending_permissions: [],
          next_seq: 8,
        },
      },
    });

    const stream = harness.elementsById.get("stream") as {
      children: Array<{
        children: Array<{
          className: string;
          innerHTML: string;
          children: Array<{
            children: Array<{ className: string; innerHTML: string }>;
          }>;
        }>;
      }>;
    };
    const rootChildren = stream.children[0]?.children ?? [];
    assert.equal(rootChildren.length, 2); // 1 work-group + 1 assistant message
    assert.equal(rootChildren[0]?.className, "work-group");
    assert.equal(rootChildren[1]?.className, "msg-assistant md");
    assert.match(rootChildren[1]?.innerHTML ?? "", /First part second part\./);

    const groupChildren = rootChildren[0]?.children[1]?.children ?? [];
    assert.equal(groupChildren.length, 3); // tc-a, tc-b, 1 merged thought block
    assert.equal(groupChildren[0]?.className, "tool");
    assert.match(groupChildren[0]?.innerHTML ?? "", /run alpha/);
    assert.match(groupChildren[0]?.innerHTML ?? "", /<span class="tool-status">completed<\/span>/);
    assert.equal(groupChildren[1]?.className, "tool");
    assert.match(groupChildren[1]?.innerHTML ?? "", /run beta/);
    assert.match(groupChildren[1]?.innerHTML ?? "", /<span class="tool-status">completed<\/span>/);
    assert.equal(groupChildren[2]?.className, "thought");
    assert.match(groupChildren[2]?.innerHTML ?? "", /Checking results\./);
  });
});
