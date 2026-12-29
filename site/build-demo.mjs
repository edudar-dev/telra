// Writes the website's demo of the sidebar: the real sidebar from ui/, and the script that
// plays its host with the test fixtures' data. Wrangler runs this before a deploy or preview.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assembleSidebarHtml } from "../src/sidebar-html.ts";
import { getBuildInfo } from "../src/version.ts";
import * as fixtures from "../test/e2e/fixtures.ts";

const at = (secondsAgo) => new Date(fixtures.FIXED_NOW_MS - secondsAgo * 1000).toISOString();
const toolCall = (seq, secondsAgo, id, title, status) => ({
  seq, ts: at(secondsAgo), type: "tool_call", tool_call_id: id, title, status,
});

// Sample copy: the fixtures have no events for ui-polisher.
const UI_EVENTS = [
  { seq: 1, ts: at(30), type: "user_prompt", text: "Polish the sign-in badge and its copy, then tell @auth-auditor when it is ready." },
  toolCall(2, 27, "tc-ui-1", "read src/ui/AuthBadge.tsx", "completed"),
  toolCall(3, 22, "tc-ui-2", "edit src/ui/AuthBadge.tsx", "completed"),
  { seq: 4, ts: at(18), type: "assistant_chunk", text: "Tightened the badge spacing and rewrote its three states." },
  { ...fixtures.AUTH_EVENTS.find(({ type }) => type === "peer_message"), seq: 5 },
  toolCall(6, 6, "tc-ui-3", "npm test -- AuthBadge", "in_progress"),
];
// As many of auth-auditor's events as the README screenshots show.
const AUTH_EVENT_COUNT = 8;

const worker = (page_id, fixture, events, permissions = []) => ({ ...fixture, page_id, events, permissions });

function demoData() {
  return {
    version: getBuildInfo().version,
    recordedAt: fixtures.FIXED_NOW_MS,
    workers: [
      worker("auth", fixtures.WORKER_AUTH, fixtures.AUTH_EVENTS.slice(0, AUTH_EVENT_COUNT)),
      worker("ui", fixtures.WORKER_UI, UI_EVENTS),
      worker("db", fixtures.WORKER_DB, fixtures.PERMISSION_EVENTS, fixtures.PENDING_PERMISSIONS),
    ],
  };
}

/** Write `sidebar.html` and `host.js` into the folder at `directory`, a URL ending in "/". */
export function buildDemo(directory) {
  mkdirSync(directory, { recursive: true });
  const host = readFileSync(new URL("./demo-host.js", import.meta.url), "utf8");
  writeFileSync(new URL("sidebar.html", directory), assembleSidebarHtml());
  writeFileSync(new URL("host.js", directory), `const DEMO = ${JSON.stringify(demoData())};\n${host}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const directory = new URL("./public/demo/", import.meta.url);
  buildDemo(directory);
  console.log(`Wrote the sidebar demo to ${fileURLToPath(directory)}`);
}
