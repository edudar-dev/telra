// The banner: cypress hills at sunset, with the main agent flying its workers like kites.
import { crewStyles, mainAgentHolding, WORKERS, worker } from "./crew.js";
import { disc, ground, skyline, sprite, strand, turf } from "./pixels.js";

const EDGE_LEFT = -800;
const EDGE_RIGHT = 1280;
const FLOOR = 214;

const CYPRESS = [
  "....t....", "....t....", "...tt....", "...ttt...", "...ttt...", "..tttt...", "..ttttt..", "..ttttt..",
  "..ttttt..", ".tttttt..", ".ttttttt.", ".ttttttt.", ".ttttttt.", ".ttttttt.", "tttttttt.", "ttttttttt",
  "ttttttttt", "ttttttttt", "ttttttttt", ".tttttttt", ".ttttttt.", ".ttttttt.", ".ttttttt.", "..tttttt.",
  "..ttttt..", "...ttt...", "....t....", "....t....", "....t....",
];
const OLIVE = [
  ".....ttttt.......", "...tttttttttt....", "..ttttttttttttt..", ".tttttttttttttt..", "ttttttttttttttttt",
  "ttttttttttttttttt", ".ttttttttttttttt.", "...tttttttttttt..", ".....tt.t..tt....", "......ttt.t......",
  ".......ttt.......", ".......tt........", ".......tt........", "......ttt........",
];
const tree = (rows) => sprite(rows, { t: "" });

// Every layer's ground, far to near. Trees stand on it, so moving a point moves them too.
const LAYERS = [
  { fill: "far", step: 3, points: [[EDGE_LEFT, 118], [-300, 96], [-120, 112], [40, 126], [120, 122], [205, 104], [262, 120], [330, 126], [420, 108], [500, 84], [600, 98], [EDGE_RIGHT, 110]], trees: [] },
  { fill: "ridge", step: 3, points: [[EDGE_LEFT, 130], [-160, 112], [-30, 128], [90, 146], [190, 140], [270, 131], [360, 140], [440, 126], [530, 102], [640, 112], [EDGE_RIGHT, 124]],
    trees: [["cypress", 178, 0.5], ["cypress", 185, 0.65], ["cypress", 192, 0.5], ["olive", 206, 0.5], ["cypress", 250, 0.6], ["cypress", 257, 0.45], ["cypress", 452, 0.9], ["cypress", 463, 0.75], ["olive", 480, 0.8], ["cypress", 512, 1.2], ["cypress", 525, 1], ["olive", -60, 1], ["cypress", -92, 1.2], ["cypress", -236, 1.3], ["olive", -262, 1.1], ["cypress", 742, 1.3]] },
  { fill: "woods", step: 3, points: [[EDGE_LEFT, 142], [-120, 126], [0, 142], [84, 160], [180, 164], [262, 150], [330, 146], [430, 140], [500, 122], [600, 114], [EDGE_RIGHT, 130]],
    trees: [["cypress", -104, 2.2], ["cypress", -78, 1.8], ["olive", -52, 1.6], ["cypress", -14, 1.7], ["cypress", 4, 1.3], ["cypress", 17, 1], ["olive", 32, 0.9], ["olive", 66, 0.6], ["cypress", 238, 0.75], ["cypress", 247, 0.95], ["cypress", 447, 1.3], ["cypress", 463, 1.8], ["olive", 484, 1.3], ["cypress", 520, 2.2], ["cypress", 546, 1.9], ["cypress", 640, 2.4], ["cypress", 670, 2], ["cypress", -218, 2], ["cypress", -296, 2.3], ["olive", 726, 1.7], ["cypress", 800, 2.2]] },
  { fill: "near", step: 2, points: [[EDGE_LEFT, 158], [-60, 148], [30, 162], [90, 172], [210, 177], [250, 170], [276, 152], [300, 145], [408, 145], [432, 150], [470, 144], [530, 132], [EDGE_RIGHT, 140]],
    trees: [["cypress", -126, 2.9], ["olive", -84, 2.4], ["cypress", -30, 2.2], ["cypress", -8, 1.7], ["olive", 20, 1.3], ["olive", 452, 1.4], ["cypress", 468, 2.6], ["cypress", 520, 2], ["olive", 556, 2.6], ["cypress", 610, 3], ["olive", 660, 2.4], ["olive", -246, 2.2], ["cypress", -330, 2.8], ["cypress", 766, 2.7], ["olive", 838, 2.3]] },
];
const TREES = { cypress: { width: 9, height: 29 }, olive: { width: 17, height: 14 } };

function heightAt(corners, x) {
  return corners.findLast(([left]) => left <= x)[1];
}

function layer({ fill, step, points, trees }) {
  const corners = skyline(points, step);
  const planted = trees.map(([kind, x, scale]) => {
    const { width, height } = TREES[kind];
    const y = heightAt(corners, x) - (height - 1) * scale;
    return `<use href="#${kind}" transform="translate(${(x - (width * scale) / 2).toFixed(1)} ${y.toFixed(1)}) scale(${scale})"/>`;
  });
  return `<g fill="var(--${fill})"><path d="${ground(corners, FLOOR)}"/>${planted.join("")}</g>`;
}

// The knoll the main agent stands on, lit along its top.
const KNOLL = skyline([[262, 160], [276, 152], [300, 145], [408, 145], [432, 150], [452, 156], [470, 166]], 2);
const knoll = `<path fill="var(--soil)" d="${turf(KNOLL, 9)}"/>
<path fill="var(--brand)" d="${turf(KNOLL, 4)}"/>
<path fill="var(--mark)" d="${turf(KNOLL.slice(4, 9), 1)}M312 145h24v1h-24zM372 145h20v1h-20z"/>
<path fill="var(--near)" d="M318 147h26v1h-26zM368 147h22v2h-22zM300 149h9v1h-9zM402 148h8v1h-8z"/>
<path fill="var(--soil)" d="M296 162h14v2h-14zM330 158h22v2h-22zM372 164h16v2h-16zM410 160h10v2h-10z"/>`;

const TUFT = ["m...b..", "o.b.o.m", "o.o.o.o", ".ooooo."];
const tufts = [[290, 144], [313, 141], [394, 141], [419, 145]]
  .map(([x, y]) => `<g transform="translate(${x} ${y})">${sprite(TUFT, { o: 'fill="var(--ink)"', b: 'fill="var(--brand)"', m: 'fill="var(--mark)"' })}</g>`)
  .join("");

const CLOUD = [
  "..............ccccc...............", "..........ccccccccccc....cccc.....", ".......ccccccccccccccccccccccccc..",
  "...cccccccccccccccccccccccccccccccc", "................................", "..ccccccccccc...cccccccccccccc....",
];
const clouds = [[214, 58, 0.8], [404, 52, 1], [448, 78, 0.8], [58, 44, 0.8], [-60, 62, 1.2], [560, 46, 1.3], [-300, 60, 1.3], [760, 64, 1.2]]
  .map(([x, y, scale]) => `<use href="#cloud" transform="translate(${x} ${y}) scale(${scale})"/>`)
  .join("");
const stars = [[262, 50], [318, 44], [440, 44], [392, 60], [24, 54], [190, 48], [500, 54], [246, 24]]
  .map(([x, y], i) => (i % 3 ? `M${x} ${y}h1v1h-1z` : `M${x} ${y - 3}h1v3h3v1h-3v3h-1v-3h-3v-1h3z`))
  .join("");

// Where the crew stands. Tethers run from the hands to the workers, which hide their ends.
const SUN = [346, 112];
const MAIN = [325, 121];
const HANDS = { left: [MAIN[0] + 4, MAIN[1]], right: [MAIN[0] + 36, MAIN[1]] };
const PLACES = {
  auth: { at: [276, 76], hand: HANDS.left, sag: 7, bubble: [-18, -9] },
  ui: { at: [337, 57], hand: HANDS.left, sag: -3, bubble: [18, -8] },
  db: { at: [400, 78], hand: HANDS.right, sag: 7, bubble: [18, -9] },
};
const SIGNS = {
  ok: "M5 7h2v2h2v-2h2v-2h2v2h-2v2h-2v2h-2v-2h-2z",
  busy: "M4 6h2v2h-2zM8 6h2v2h-2zM12 6h2v2h-2z",
  ask: "M8 3h2v5h-2zM8 9h2v2h-2z",
};

function tether({ id, state }) {
  const { at: [x, y], hand, sag } = PLACES[id];
  return `<path class="tether ${state}" data-tether="${id}" d="${strand(hand, [x + 8, y + 16], sag)}"/>`;
}

function flyer({ id, state }) {
  const { at: [x, y], bubble: [bubbleX, bubbleY] } = PLACES[id];
  return `<g class="flyer ${state}" data-flyer="${id}" transform="translate(${x} ${y})"><g class="hover">
<g>${worker}</g>
<g class="sign" data-sign="${id}" transform="translate(${bubbleX} ${bubbleY})">
<path fill="var(--ink)" stroke="var(--rim)" d="M2 0h14v1h1v12h-1v1h-14v-1h-1v-12h1z"/><path fill="currentColor" d="${SIGNS[state]}"/></g>
</g></g>`;
}

// The peer link of the logo, between the first two workers.
const peerLink = `<path class="peer" d="${strand([293, 84], [337, 70], 5)}"/>`;

const scene = `<svg class="scene" viewBox="0 0 480 180" shape-rendering="crispEdges" aria-hidden="true">
<defs><g id="cypress">${tree(CYPRESS)}</g><g id="olive">${tree(OLIVE)}</g>
<g id="cloud">${sprite(CLOUD, { c: "" })}</g></defs>
<g fill="var(--cloud)">${clouds}</g>
<path class="stars" fill="var(--mark)" d="${stars}"/>
<path fill="var(--sun)" transform="translate(${SUN})" d="${disc(33)}"/>
<path fill="var(--haze)" d="M306 108h22v2h-22zM362 100h26v2h-26zM322 126h50v2h-50z"/>
${LAYERS.map(layer).join("\n")}
${knoll}${tufts}
${WORKERS.map(tether).join("")}${peerLink}
<g transform="translate(${MAIN})">${mainAgentHolding}</g>
${WORKERS.map(flyer).join("\n")}
</svg>`;

// Three workers' event streams, running in from the page edge below the headline.
const STREAMS = [
  { state: "ok", y: 20, end: 300, events: [96, 178, 244] },
  { state: "busy", y: 44, end: 376, events: [60, 150, 212, 318] },
  { state: "ask", y: 68, end: 246, events: [120, 196] },
];
const streams = `<svg class="streams" viewBox="0 0 400 88" aria-hidden="true">${STREAMS.map(({ state, y, end, events }) =>
  `<g class="${state}"><path d="M0 ${y}H${end}" stroke="currentColor" stroke-width="1.4"/>
${events.map((x) => `<circle cx="${x}" cy="${y}" r="2.6" fill="currentColor"/>`).join("")}
<circle cx="${end}" cy="${y}" r="4.2" fill="var(--ink)" stroke="currentColor" stroke-width="1.6"/></g>`).join("")}</svg>`;

export const banner = `<div class="spread">
<h2>Send agents to work.<br><em>Steer them mid-turn.</em></h2>
<div class="panorama" aria-hidden="true">${scene}</div>
${streams}
</div>`;

export const bannerStyles = `${crewStyles}
.spread {
  --cloud: light-dark(var(--surface), oklch(33% .045 var(--hue)));
  --sun: light-dark(oklch(99.5% .012 var(--hue)), oklch(95% .035 var(--hue)));
  --haze: light-dark(oklch(89% .07 var(--hue)), oklch(56% .085 var(--hue)));
  --far: light-dark(oklch(82% .07 var(--hue)), oklch(45% .07 var(--hue)));
  --ridge: light-dark(oklch(70% .08 var(--hue)), oklch(37% .055 var(--hue)));
  --woods: light-dark(oklch(49% .07 var(--hue)), oklch(30% .045 var(--hue)));
  --near: light-dark(oklch(25% .045 var(--hue)), oklch(21% .035 var(--hue)));
  --soil: light-dark(oklch(41% .066 var(--hue)), oklch(38% .06 var(--hue)));
  --twilight: light-dark(var(--page), var(--tile));
  --shade: light-dark(var(--code), var(--page));
  position: relative; isolation: isolate; min-height: clamp(200px, 26vw, 345px);
  display: flex; align-items: center; padding: 0 0 4.4% 5%;
}
.spread h2 { margin: 0; font: bold min(4.3vw, 57px)/1.04 var(--serif); letter-spacing: -.05em; }
.spread em { font-weight: 400; color: var(--link); }
.panorama {
  position: absolute; inset: 0 calc(50% - 50vw); overflow: hidden; z-index: -2; border-block: 1px solid var(--text);
  background: linear-gradient(var(--shade), var(--twilight) 35%, var(--haze) 92%);
}
.scene {
  position: absolute; width: min(100vw, 1328px); height: auto; left: 50%; transform: translateX(-50%);
  bottom: max(-4vw, -53px); overflow: visible;
}
.stars { opacity: 0; }
.tether { fill: light-dark(var(--ink), var(--brand)); }
.peer { fill: var(--brass); }
.streams {
  position: absolute; z-index: -1; bottom: 1px; left: calc(50% - 50vw); width: auto; height: clamp(46px, 5.6vw, 74px);
  mask-image: linear-gradient(to right, transparent 6%, #000 60%);
}
@media (prefers-color-scheme: dark) {
  .spread em { color: oklch(85% .08 var(--hue)); }
  .stars { opacity: 1; }
}
@media screen {
  ${WORKERS.map(({ id }) => `main:has(#worker-${id}:not(:checked)) [data-sign="${id}"] { display: none; }
  main:has(#worker-${id}:checked) [data-tether="${id}"] { fill: currentColor; }`).join("\n  ")}
  main:has(#db-answered:checked) :is([data-flyer="db"], [data-tether="db"]) { color: var(--ok); }
}
@media (prefers-reduced-motion: no-preference) {
  .hover { animation: hover 4.5s steps(3) infinite; }
  [data-flyer="ui"] .hover { animation-delay: -1.5s; }
  [data-flyer="db"] .hover { animation-delay: -3s; }
  @keyframes hover { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-2px); } }
}
@media (max-width: 57rem) { .spread h2 { font-size: min(4.3vw, 32px); } }
@media (max-width: 39rem) {
  .spread { min-height: clamp(244px, 65vw, 338px); padding: 0; align-items: start; justify-content: center; }
  .spread h2 { font-size: clamp(27px, 7.6vw, 42px); text-align: center; margin-top: 4.5vw; }
  .scene { width: min(140vw, 706px); bottom: -6vw; left: 27%; }
  .streams { display: none; }
}
`;
