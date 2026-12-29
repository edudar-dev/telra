// The logo brought to life: a gold main agent holding three workers on tethers.
import { mirrored, sprite } from "./pixels.js";

/** The sidebar's demo workers. Their state colours the banner and the diagram. */
export const WORKERS = [
  { id: "auth", name: "auth-auditor", state: "ok" },
  { id: "ui", name: "ui-polisher", state: "busy" },
  { id: "db", name: "db-migrator", state: "ask" },
];

const MAIN = [
  ".........ooooooo.........",
  "......ooobbbbbbbooo......",
  "....oobbbbbbbbbbbssoo....",
  "...obmmmmbbbbbbbbbssso...",
  "..obmmbbbbbbbbbbbbbssso..",
  "..obmbbbbbbbbbbbbbbssso..",
  ".obmbvvvvvvvvvvvvvvvbsso.",
  ".obbvvvvvvvvvvvvvvvvvsso.",
  ".obbvvveeevvvvveeevvvsso.",
  "obbbvvveeevvvvveeevvvssso",
  "obbbvvveeevvvvveeevvvssso",
  "obbbvvveeevvvvveeevvvssso",
  "obbbvvvvvvvvvvvvvvvvvssso",
  ".obbvvvvvvvvvvvvvvvvvsso.",
  ".obbbvvvvvvvvvvvvvvvbsso.",
  ".obbbbbbbbbbbbbbbbbbssso.",
  "..obbbbbbbbbbbbbbbbssso..",
  "..osbbbbbbbbbbbbbbsssso..",
  "...osssbbbbbbbbsssssso...",
  "....oosssssssssssssoo....",
  "......ooosssssssooo......",
  "....oooooooooooooooooo...",
  "....obbbso......obbbso...",
  "....oooooo......oooooo...",
];

const ARM = [
  ".ooo....",
  "obmbo...",
  "obbbo...",
  "obbso...",
  ".obso...",
  ".obbso..",
  "..obbso.",
  "..osbbso",
  "...osbbo",
  "....osso",
];

const WORKER = [
  ".....ooooooo.....",
  "...oommmmmmmoo...",
  "..ommmmmmmmmmso..",
  ".ommmmmmmmmmmsso.",
  ".ommvvvvvvvvvsso.",
  "ommvvvvvvvvvvvsso",
  "ommvveevvveevvsso",
  "ommvveevvveevvsso",
  "ommvveevvveevvsso",
  "ommvvvvvvvvvvvsso",
  ".omsvvvvvvvvvsso.",
  ".omsssssssssssso.",
  "..ossssslssssso..",
  "...oosssssssoo...",
  ".....ooooooo.....",
];

const MAIN_PALETTE = {
  o: 'fill="var(--rim)"',
  b: 'fill="var(--brand)"',
  s: 'fill="var(--brass)"',
  m: 'fill="var(--mark)"',
  v: 'fill="var(--ink)"',
  e: 'class="eyes" fill="var(--mark)"',
};
const WORKER_PALETTE = {
  o: 'fill="var(--rim)"',
  m: 'fill="var(--mark)"',
  s: 'fill="var(--ash)"',
  v: 'fill="var(--ink)"',
  l: 'fill="currentColor"',
  e: 'class="eyes" fill="currentColor"',
};

/** 25 by 24 pixels, standing on its bottom edge. */
export const mainAgent = sprite(MAIN, MAIN_PALETTE);

/** The main agent with raised hands, whose tops are at 4,0 and 36,0. */
export const mainAgentHolding = `<g transform="translate(2 0)">${sprite(ARM, MAIN_PALETTE)}</g>
<g transform="translate(31 0)">${sprite(mirrored(ARM), MAIN_PALETTE)}</g>
<g transform="translate(8 2)">${mainAgent}</g>`;

/** 17 by 19 pixels, propeller included. */
export const worker = `<g class="rotor" fill="var(--rim)"><path class="blade" d="M1 0h15v2h-15z"/><path d="M8 1h1v4h-1z"/></g>
<g transform="translate(0 4)">${sprite(WORKER, WORKER_PALETTE)}</g>`;

export const crewStyles = `
:root {
  --ink: oklch(25% .045 var(--hue)); --brass: oklch(58% .095 calc(var(--hue) - 12));
  --rim: light-dark(var(--ink), oklch(47% .07 var(--hue))); --ash: oklch(79% .035 var(--hue));
  --ok: oklch(76% .15 150); --busy: oklch(74% .12 245); --ask: oklch(80% .15 70);
}
.ok { color: var(--ok); } .busy { color: var(--busy); } .ask { color: var(--ask); }
@media (prefers-reduced-motion: no-preference) {
  .eyes { transform-origin: center; transform-box: fill-box; animation: blink 5.2s infinite; }
  .blade { transform-origin: center; transform-box: fill-box; animation: spin .32s steps(1) infinite; }
  @keyframes blink { 0%, 46%, 50%, 100% { transform: none; } 48% { transform: scaleY(.15); } }
  @keyframes spin { 50% { transform: scaleX(.45); } }
}
`;
