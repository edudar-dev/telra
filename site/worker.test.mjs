// Run with: node --test site/worker.test.mjs
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildDemo } from "./build-demo.mjs";
import { WORKERS } from "./crew.js";
import { disc, mirrored, skyline, sprite, strand } from "./pixels.js";
import worker from "./worker.js";

const ORIGIN = "https://telra.edudar.dev";
const ICON_PREFIX = "data:image/svg+xml,";
const RELEASES = "https://github.com/edudar-dev/telra/releases";
const TAG = "v1.2.3";
const LOOKUP_TIMEOUT_MS = 2000;
const VERSION_LINK = /<a class="version"/;

const request = (path, method = "GET") => worker.fetch(new Request(ORIGIN + path, { method }));
const page = async () => (await request("/")).text();
const repoFile = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const unescapeHtml = (text) => text.replaceAll("&gt;", ">").replaceAll("&amp;", "&");

const realFetch = globalThis.fetch;
const realWarn = console.warn;

const redirect = (location, status = 302) => async () =>
  new Response(null, { status, headers: { location } });

// Stands in for GitHub, so that no test reaches the network.
const serveLatest = (reply) => {
  globalThis.fetch = async (url, options) => {
    assert.equal(url, `${RELEASES}/latest`);
    assert.equal(options.redirect, "manual");
    return reply(options);
  };
};

beforeEach(() => {
  console.warn = () => {};
  serveLatest(redirect(`${RELEASES}/tag/${TAG}`));
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
});

// Comments and layout whitespace differ between the asset and its inline copy.
const shapes = (svg) =>
  [...svg.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<(rect|line|circle|g)\b([^>]*?)\/?>/g)].map(
    ([, tag, attributes]) => [tag, ...(attributes.match(/[\w-]+="[^"]*"/g) ?? []).sort()],
  );

for (const path of ["/", "/index.html"]) {
  test(`${path} serves the cacheable landing page`, async () => {
    const response = await request(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "public, max-age=300");
    assert.match(await response.text(), /<title>Telra: /);
  });
}

for (const path of ["/install.sh", "/install.ps1", "/missing"]) {
  test(`${path} is not found`, async () => {
    assert.equal((await request(path)).status, 404);
  });
}

test("HEAD is answered and other methods are refused", async () => {
  assert.equal((await request("/", "HEAD")).status, 200);
  const response = await request("/", "POST");
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET, HEAD");
});

test("every command block appears in the README", async () => {
  const readme = repoFile("README.md").replaceAll("\r\n", "\n");
  const commands = [...(await page()).matchAll(/<pre><code>([\s\S]*?)<\/code><\/pre>/g)];
  assert.ok(commands.length > 0);
  for (const [, command] of commands) {
    assert.ok(readme.includes(unescapeHtml(command).replaceAll("\r\n", "\n")), command);
  }
});

test("the stated Node.js requirement matches package.json", async () => {
  const { engines } = JSON.parse(repoFile("package.json"));
  assert.ok(unescapeHtml(await page()).includes(engines.node));
});

test("the inline icon matches assets/logo.svg", async () => {
  const href = (await page()).match(/<link rel="icon" href="([^"]+)">/)[1];
  assert.ok(href.startsWith(ICON_PREFIX));
  const inline = decodeURIComponent(href.slice(ICON_PREFIX.length));
  assert.deepEqual(shapes(inline), shapes(repoFile("assets/logo.svg")));
});

test("the version links to its release tag", async () => {
  assert.ok((await page()).includes(`href="${RELEASES}/tag/${TAG}">${TAG}</a>`));
});

const BAD_LOOKUPS = {
  "fails": async () => {
    throw new TypeError("fetch failed");
  },
  "does not redirect": redirect(`${RELEASES}/tag/${TAG}`, 200),
  "redirects elsewhere": redirect("https://example.com/releases/tag/v1.2.3"),
  "returns an odd tag": redirect(`${RELEASES}/tag/<script>`),
  "has no release": redirect(RELEASES),
};

for (const [outcome, reply] of Object.entries(BAD_LOOKUPS)) {
  test(`there is no version when the lookup ${outcome}`, async () => {
    serveLatest(reply);
    const body = await page();
    assert.doesNotMatch(body, VERSION_LINK);
    assert.doesNotMatch(body, /<script>/);
  });
}

test("there is no version when the lookup times out", async (t) => {
  const timeout = t.mock.method(AbortSignal, "timeout", () =>
    AbortSignal.abort(new DOMException("timed out", "TimeoutError")),
  );
  serveLatest(async ({ signal }) => {
    signal.throwIfAborted();
    return redirect(`${RELEASES}/tag/${TAG}`)();
  });
  assert.doesNotMatch(await page(), VERSION_LINK);
  assert.deepEqual(timeout.mock.calls[0].arguments, [LOOKUP_TIMEOUT_MS]);
});

test("every index link reaches an ID", async () => {
  const body = await page();
  const index = body.match(/<div class="index"[^>]*>([\s\S]*?)<\/div>/)[1];
  const targets = [...index.matchAll(/href="#([^"]+)"/g)].map(([, id]) => id);
  assert.ok(targets.length > 0);
  for (const id of targets) assert.ok(body.includes(` id="${id}"`), id);
});

test("the page's only script is the demo host, and it works without it", async () => {
  const body = await page();
  assert.deepEqual(body.match(/<script\b[^>]*>/g), ['<script src="demo/host.js" defer>']);
  const screenshots = [...body.matchAll(/(?:src|srcset)="(demo\/[^"]+\.png)"/g)];
  assert.equal(screenshots.length, 2);
  for (const [, path] of screenshots) {
    assert.ok(existsSync(new URL(`./public/${path}`, import.meta.url)), path);
  }
});

test("sprites turn each letter's runs into one path, and skip the rest", () => {
  assert.equal(
    sprite(["aa.a", ".bb."], { a: 'fill="red"' }),
    '<path fill="red" d="M0 0h2v1h-2zM3 0h1v1h-1z"/>',
  );
  assert.deepEqual(mirrored(["ab.", ".cd"]), [".ba", "dc."]);
});

test("pixel shapes stay on the grid", () => {
  assert.equal(disc(1), "M-1 -1h2v1h-2zM-1 0h2v1h-2z");
  assert.equal(strand([0, 0], [2, 0], 0), "M0 0h1v1h-1zM1 0h1v1h-1zM2 0h1v1h-1z");
  assert.deepEqual(skyline([[0, 0], [10, 4]], 2), [[0, 0], [5, 2], [10, 4]]);
});

test("the banner holds the headline, decorative art and the three demo workers", async () => {
  const body = await page();
  assert.ok(body.includes("Send agents to work.<br><em>Steer them mid-turn.</em>"));
  assert.match(body, /<div class="panorama" aria-hidden="true">/);
  assert.match(body, /<svg class="streams"[^>]* aria-hidden="true">/);
  for (const { id } of WORKERS) assert.ok(body.includes(`data-flyer="${id}"`), id);
});

test("the demo workers are the ones in the sidebar fixtures", async () => {
  const fixtures = await import("../test/e2e/fixtures.ts");
  const names = [fixtures.WORKER_AUTH, fixtures.WORKER_UI, fixtures.WORKER_DB].map(({ name }) => name);
  assert.deepEqual(WORKERS.map(({ name }) => name), names);
});

test("the demo build writes the real sidebar and a host with the page's workers", () => {
  const directory = mkdtempSync(join(tmpdir(), "telra-demo-"));
  try {
    buildDemo(pathToFileURL(`${directory}/`));
    assert.ok(readFileSync(join(directory, "sidebar.html"), "utf8").includes('id="promptInput"'));
    const host = readFileSync(join(directory, "host.js"), "utf8");
    const demo = JSON.parse(host.match(/^const DEMO = (.*);$/m)[1]);
    assert.deepEqual(
      demo.workers.map(({ page_id, name }) => ({ id: page_id, name })),
      WORKERS.map(({ id, name }) => ({ id, name })),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const spawnCalls = async () =>
  [...(await page()).matchAll(/<div class="call tool-call"[^>]*>[\s\S]*?<dl>([\s\S]*?)<\/dl>/g)].map(
    ([, list]) =>
      Object.fromEntries(
        [...list.matchAll(/<dt>(.*?)<\/dt><dd>([\s\S]*?)<\/dd>/g)].map(([, dt, dd]) => [dt, dd]),
      ),
  );

test("every telra-ctl wait flag is in the command's usage text", async () => {
  const usage = repoFile("src/worker-ctl.ts").match(/telra-ctl wait \[.*/)[0];
  const flags = [...(await page()).matchAll(/<span>telra-ctl wait<\/span> (--[\w-]+)/g)];
  assert.equal(flags.length, 3);
  for (const [, flag] of flags) assert.ok(usage.includes(flag), flag);
});

test("every parameter of the example call is in the spawn_worker schema", async () => {
  const { TOOLS } = await import("../src/mcp/mcp-tools.ts");
  const { properties } = TOOLS.find(({ name }) => name === "spawn_worker").inputSchema;
  const calls = await spawnCalls();
  assert.equal(calls.length, WORKERS.length);
  for (const call of calls) {
    for (const parameter of Object.keys(call)) assert.ok(Object.hasOwn(properties, parameter), parameter);
    assert.ok(properties.mode.enum.includes(call.mode), call.mode);
  }
});

test("the example calls match the demo workers' settings and prompts", async () => {
  const directory = mkdtempSync(join(tmpdir(), "telra-demo-"));
  try {
    buildDemo(pathToFileURL(`${directory}/`));
    const host = readFileSync(join(directory, "host.js"), "utf8");
    const { workers } = JSON.parse(host.match(/^const DEMO = (.*);$/m)[1]);
    assert.deepEqual(
      await spawnCalls(),
      workers.map(({ name, model, thought_level, mode, events }) => ({
        name,
        model,
        thought_level,
        mode,
        prompt: events.find(({ type }) => type === "user_prompt").text,
      })),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("each row has decorative artwork in both margins", async () => {
  const body = await page();
  const rows = body.match(/<div class="row"/g).length;
  assert.equal(body.match(/<div class="gutter (?:left|right)" aria-hidden="true">/g).length, rows * 2);
});
