import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assembleSidebarHtml } from "../../src/sidebar-html.ts";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";

interface SwitcherWorker {
  worker_id: string;
  name?: string;
  status?: string;
  last_seq?: number | null;
  parent_worker_id?: string;
  depth?: number;
}

interface OrderedEntry {
  worker: SwitcherWorker;
  depth: number;
  parentName: string | null;
}

interface MockTabEl {
  dataset: Record<string, string>;
  children: Array<{
    title: string;
    innerHTML: string;
    getAttribute: (k: string) => string | null;
  }>;
}

async function loadOrderOpenWorkers() {
  const url = new URL("../../ui/scripts/navigation/switcher.js", import.meta.url).href;
  return ((await import(url)) as { orderOpenWorkers: (w?: SwitcherWorker[]) => OrderedEntry[] })
    .orderOpenWorkers;
}

async function renderTabs(workers: SwitcherWorker[], activeWorkerId = workers[0]?.worker_id) {
  const harness = createSidebarHarness();
  const initMsg = harness.postedMessages[0] as { id: number };
  harness.respond(initMsg.id, { hostCapabilities: {}, hostContext: { theme: "dark" } });
  await harness.flush();
  harness.sendFromHost({
    jsonrpc: "2.0",
    method: "ui/notifications/tool-result",
    params: {
      structuredContent: {
        conversation_id: "conv-tree",
        workers: workers.map((w) => ({
          status: "running",
          model: "gemini-neon",
          thought_level: "medium",
          mode: "default",
          cwd: "/w",
          last_seq: 1,
          ...w,
        })),
        active_worker_id: activeWorkerId ?? null,
        events: [],
        pending_permissions: [],
        next_seq: 1,
      },
    },
  });
  return (harness.elementsById.get("switcher") as { children: MockTabEl[] }).children;
}

const project = (entries: OrderedEntry[]) =>
  entries.map((e) => ({ id: e.worker.worker_id, depth: e.depth, parent: e.parentName }));

describe("orderOpenWorkers", () => {
  it("orders depth-first while preserving sibling order", async () => {
    const order = await loadOrderOpenWorkers();
    assert.deepEqual(
      project(
        order([
          { worker_id: "w-a", name: "a" },
          { worker_id: "w-b", name: "b" },
          { worker_id: "w-a1", name: "a1", parent_worker_id: "w-a", depth: 1 },
          { worker_id: "w-a1a", name: "a1a", parent_worker_id: "w-a1", depth: 2 },
          { worker_id: "w-a2", name: "a2", parent_worker_id: "w-a", depth: 1 },
          { worker_id: "w-b1", name: "b1", parent_worker_id: "w-b", depth: 1 },
        ]),
      ),
      [
        { id: "w-a", depth: 0, parent: null },
        { id: "w-a1", depth: 1, parent: "a" },
        { id: "w-a1a", depth: 2, parent: "a1" },
        { id: "w-a2", depth: 1, parent: "a" },
        { id: "w-b", depth: 0, parent: null },
        { id: "w-b1", depth: 1, parent: "b" },
      ],
    );
  });

  it("promotes orphans to top level and falls back to worker_id for parentName", async () => {
    const order = await loadOrderOpenWorkers();
    assert.deepEqual(
      project(
        order([
          { worker_id: "w-orphan", name: "orphan", parent_worker_id: "w-gone", depth: 2 },
          { worker_id: "w-nameless" },
          { worker_id: "w-child", name: "child", parent_worker_id: "w-nameless", depth: 1 },
        ]),
      ),
      [
        { id: "w-orphan", depth: 0, parent: null },
        { id: "w-nameless", depth: 0, parent: null },
        { id: "w-child", depth: 1, parent: "w-nameless" },
      ],
    );
    assert.deepEqual(order([]), []);
    assert.deepEqual(project(order([{ worker_id: "", name: "idless" }])), [
      { id: "", depth: 0, parent: null },
    ]);
  });

  it("breaks self-parent and multi-node cycles cleanly without dropping workers", async () => {
    const order = await loadOrderOpenWorkers();
    assert.deepEqual(
      project(
        order([
          { worker_id: "w-self", name: "self", parent_worker_id: "w-self", depth: 1 },
          { worker_id: "w-c1", name: "c1", parent_worker_id: "w-c2", depth: 1 },
          { worker_id: "w-c2", name: "c2", parent_worker_id: "w-c1", depth: 1 },
          { worker_id: "w-tail", name: "tail", parent_worker_id: "w-c2", depth: 2 },
        ]),
      ),
      [
        { id: "w-self", depth: 0, parent: null },
        { id: "w-c1", depth: 0, parent: null },
        { id: "w-c2", depth: 1, parent: "c1" },
        { id: "w-tail", depth: 2, parent: "c2" },
      ],
    );
  });
});

describe("renderSwitcher hierarchy", () => {
  it("strips export syntax during sidebar HTML assembly", () => {
    const script = assembleSidebarHtml().match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script);
    assert.doesNotThrow(() => new Function(script));
    assert.doesNotMatch(script, /^\s*export\s+function\s+orderOpenWorkers/m);
  });

  it("renders nested tabs with data-depth, cue, and parent labels while keeping flat tabs unchanged", async () => {
    const tabs = await renderTabs([
      { worker_id: "w-impl", name: "impl", status: "idle", last_seq: 5 },
      { worker_id: "w-flat", name: "docs", status: "idle", last_seq: 2 },
      {
        worker_id: "w-rev",
        name: "reviewer",
        status: "running",
        last_seq: 3,
        parent_worker_id: "w-impl",
        depth: 1,
      },
      {
        worker_id: "w-vis",
        name: "visual",
        status: "needs_permission",
        last_seq: null,
        parent_worker_id: "w-rev",
        depth: 2,
      },
    ]);
    assert.deepEqual(
      tabs.map((t) => t.dataset.workerId),
      ["w-impl", "w-rev", "w-vis", "w-flat"],
    );
    const [impl, rev, vis, flat] = tabs;
    assert.ok(impl && rev && vis && flat);
    assert.equal("depth" in impl.dataset, false);
    assert.doesNotMatch(impl.children[0]?.innerHTML ?? "", /pill-tree-cue/);
    assert.equal(impl.children[0]?.getAttribute("aria-label"), "impl · idle · seq 5");
    assert.equal("depth" in flat.dataset, false);
    assert.equal(flat.children[0]?.title, "docs · idle · seq 2");

    assert.equal(rev.dataset.depth, "1");
    assert.match(
      rev.children[0]?.innerHTML ?? "",
      /<span class="pill-tree-cue" aria-hidden="true">↳<\/span>/,
    );
    assert.equal(rev.children[0]?.title, "reviewer · child of impl · running · seq 3");
    assert.equal(
      rev.children[0]?.getAttribute("aria-label"),
      "reviewer · child of impl · running · seq 3",
    );

    assert.equal(vis.dataset.depth, "2");
    assert.match(
      vis.children[0]?.innerHTML ?? "",
      /<span class="pill-tree-cue" aria-hidden="true">↳↳<\/span>/,
    );
    assert.equal(
      vis.children[0]?.getAttribute("aria-label"),
      "visual · child of reviewer · needs_permission",
    );
  });

  it("promotes grandchild to top level when its middle parent is closed", async () => {
    const tabs = await renderTabs([
      { worker_id: "w-root", name: "root", status: "idle", last_seq: 4 },
      {
        worker_id: "w-mid",
        name: "mid",
        status: "closed",
        last_seq: 2,
        parent_worker_id: "w-root",
        depth: 1,
      },
      {
        worker_id: "w-leaf",
        name: "leaf",
        status: "running",
        last_seq: 1,
        parent_worker_id: "w-mid",
        depth: 2,
      },
    ]);
    assert.deepEqual(
      tabs.map((t) => t.dataset.workerId),
      ["w-root", "w-leaf"],
    );
    assert.equal("depth" in (tabs[1]?.dataset ?? {}), false);
    assert.doesNotMatch(tabs[1]?.children[0]?.innerHTML ?? "", /pill-tree-cue/);
    assert.equal(tabs[1]?.children[0]?.getAttribute("aria-label"), "leaf · running · seq 1");
  });

  it("renders cyclic workers without losing any tab", async () => {
    const tabs = await renderTabs([
      { worker_id: "w-a", name: "alpha", status: "running", last_seq: 1, parent_worker_id: "w-b" },
      { worker_id: "w-b", name: "beta", status: "idle", last_seq: 2, parent_worker_id: "w-a" },
    ]);
    assert.deepEqual(
      tabs.map((t) => t.dataset.workerId),
      ["w-a", "w-b"],
    );
    assert.equal("depth" in (tabs[0]?.dataset ?? {}), false);
    assert.equal(tabs[1]?.dataset.depth, "1");
    assert.equal(
      tabs[1]?.children[0]?.getAttribute("aria-label"),
      "beta · child of alpha · idle · seq 2",
    );
  });
});
