// How a conversation reaches its workers, and how the main agent waits for them.
import { mainAgent, WORKERS, worker } from "./crew.js";
import { sprite } from "./pixels.js";

const PANE = sprite(
  [
    "oooooooooooooooooooooooooo",
    "obbbbbbbbbbbbbbbbbbbbbbbbo",
    "obgggbbmmmbbmmmbbbbbbbbbbo",
    "obgggbbmmmbbmmmbbbbbbbbbbo",
    "obbbbbbbbbbbbbbbbbbbbbbbbo",
    "oooooooooooooooooooooooooo",
    "ommmmmmmmmmmmmmmmmmmmmmmmo",
    "ommmmmmmmmsssssssssssssmmo",
    "ommmmmmmmmsssssssssssssmmo",
    "ommmmmmmmmmmmmmmmmmmmmmmmo",
    "omoooooooooommmmmmmmmmmmmo",
    "ommmmmmmmmmmmmmmmmmmmmmmmo",
    "omoooooooooooooommmmmmmmmo",
    "ommmmmmmmmmmmmmmmmmmmmmmmo",
    "omaaaaaaaaaaaaaaaaaaaaaamo",
    "omaaaooooaaooooaaaaaaaaamo",
    "omaaaaaaaaaaaaaaaaaaaaaamo",
    "ommmmmmmmmmmmmmmmmmmmmmmmo",
    "omssssssssssssssssssssssmo",
    "omssssssssssssssssssbbssmo",
    "omssssssssssssssssssssssmo",
    "ommmmmmmmmmmmmmmmmmmmmmmmo",
    "oooooooooooooooooooooooooo",
  ],
  {
    o: 'fill="var(--rim)"',
    b: 'fill="var(--brand)"',
    m: 'fill="var(--mark)"',
    s: 'fill="var(--ash)"',
    a: 'class="ask" fill="currentColor"',
    g: 'class="ok" fill="currentColor"',
  },
);

const step = (viewBox, art, name, caption) => `<div><svg aria-hidden="true" viewBox="${viewBox}"
shape-rendering="crispEdges">${art}</svg><strong>${name}</strong><small>${caption}</small></div>`;

const TRIO = [
  [0, 9],
  [10, 0],
  [20, 9],
];
const trio = WORKERS.map(
  ({ state }, i) => `<g class="${state}" transform="translate(${TRIO[i]})">${worker}</g>`,
).join("");

// The settings and prompts the demo sidebar shows for the same workers.
const CALLS = {
  auth: {
    model: "gemini-helium",
    thought_level: "high",
    mode: "auto",
    prompt: "Audit the session refresh middleware for race conditions and fix parallel rotation.",
  },
  ui: {
    model: "gemini-neon",
    thought_level: "medium",
    mode: "default",
    prompt: "Polish the sign-in badge and its copy, then tell @auth-auditor when it is ready.",
  },
  db: {
    model: "gemini-carbon",
    thought_level: "low",
    mode: "default",
    prompt: "Generate and dry-run the index migration for conversation_events.",
  },
};

const spawn = ({ id, name }) => `<div class="call tool-call" data-worker="${id}">
<code><span>spawn_worker</span></code>
<dl>${Object.entries({ name, ...CALLS[id] })
  .map(([parameter, value]) => `<dt>${parameter}</dt><dd>${value}</dd>`)
  .join("")}</dl>
</div>`;

// `telra-ctl wait` also returns early for a worker error or a message to main.
const WAITS = [
  {
    flag: "--any",
    label: "Any",
    note: "Returns when a worker finishes its turn. This is the default.",
  },
  {
    flag: "--all-idle",
    label: "All idle",
    note: "Returns when every worker has finished its turn.",
  },
  {
    flag: "--until-message",
    label: "Message",
    note: "Returns when a worker messages the main agent.",
  },
];
const wait = (
  { flag, label, note },
  i,
) => `<input type="radio" name="wait" id="wait${flag.slice(1)}"${i ? "" : " checked"}>
<label for="wait${flag.slice(1)}">${label}</label>
<div><pre class="call"><code><span>telra-ctl wait</span> ${flag}</code></pre>
<p class="note">${note}</p></div>`;

export const howStyles = `
.flow {
  display: grid; grid-template-columns: 1fr 12% 1fr 12% 1fr; text-align: center; align-items: start;
  margin: 1.45rem 0;
}
.flow div { display: grid; justify-items: center; }
.flow svg { width: 5rem; height: 4.5rem; }
.flow strong { font: 600 1.02rem/1.45 var(--mono); margin: .5rem 0 .15rem; }
.flow small { color: var(--muted); font-size: .86rem; line-height: 1.35; text-wrap: balance; }
.flow i { border-top: 2px dashed var(--brand); margin: 2.3rem .2rem 0; position: relative; }
.flow i:after {
  content: ""; width: .52rem; height: .52rem; position: absolute; right: 0; top: -.38rem;
  border-right: 2px solid var(--link); border-top: 2px solid var(--link); transform: rotate(45deg);
}
.call { margin-top: .4rem; margin-bottom: 0; }
.call span { color: var(--link); font-weight: 650; }
.tool-call { background: var(--code); border-left: 3px solid var(--brand); padding: .74rem 1rem; font: .89rem/1.6 var(--mono); }
.tool-call dl { display: grid; grid-template-columns: auto 1fr; gap: 0 1.4rem; margin: .1rem 0 0; }
.tool-call dt { color: var(--muted); }
.tool-call dd { margin: 0; overflow-wrap: anywhere; }
.waiting { border-top: 1px solid var(--border); margin-top: 1.5rem; padding-top: 1.3rem; }
.waiting > p { margin-top: .5rem; }
.waiting .choices, .waiting .choices p { margin-bottom: 0; }
.waiting .note { margin-top: .5rem; }
@media (max-width: 39rem) {
  .flow { grid-template-columns: 1fr 5% 1fr 5% 1fr; margin: 1.15rem 0; }
  .flow i { margin: 1.75rem 0 0; }
  .flow svg { width: 3.9rem; height: 3.5rem; }
  .flow small { font-size: .8rem; }
  .flow strong { font-size: .9rem; }
  .tool-call { font-size: .8rem; padding: .75rem .55rem; }
  .tool-call dl { column-gap: .8rem; }
  .flow i:after { width: .36rem; height: .36rem; top: -.29rem; }
}
`;

export const howItWorks = `<section id="how">
<h2>How it works</h2>
<p>Telra is a plugin for Antigravity Desktop. The main agent starts workers, each an isolated
<code>agy acp</code> session with its own model, effort and mode. You follow and steer all of
them from one sidebar.</p>
<div class="flow">
${step("0 0 25 24", mainAgent, "Main agent", "Hands out the work")}<i></i>
${step("0 0 37 28", trio, "Workers", "Run side by side")}<i></i>
${step("0 0 26 23", PANE, "Sidebar", "Shows every turn")}
</div>
<span class="caption">Example · Main agent’s tool call</span>
${WORKERS.map(spawn).join("\n")}
<div class="waiting">
<span class="caption">Quiet waiting</span>
<p>The main agent waits in the terminal, so watching workers costs it no tokens. A worker
error or a message to the main agent ends any wait early.</p>
<div class="choices" role="group" aria-label="What to wait for">
${WAITS.map(wait).join("\n")}
</div>
</div>
</section>`;
