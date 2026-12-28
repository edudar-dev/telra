// Run with: node --test site/worker.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import worker from "./worker.js";

const ORIGIN = "https://telra.edudar.dev";
const ICON_PREFIX = "data:image/svg+xml,";

const request = (path, method = "GET") => worker.fetch(new Request(ORIGIN + path, { method }));
const page = async () => (await request("/")).text();
const repoFile = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const unescapeHtml = (text) => text.replaceAll("&gt;", ">").replaceAll("&amp;", "&");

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
  const readme = repoFile("README.md");
  const commands = [...(await page()).matchAll(/<pre><code>([\s\S]*?)<\/code><\/pre>/g)];
  assert.ok(commands.length > 0);
  for (const [, command] of commands) assert.ok(readme.includes(unescapeHtml(command)), command);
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
