// Side artwork that fills the margins out to the window's edges: in each group a main agent,
// moored to the text, flies its workers, and each worker trails a miniature of its turn.
// It is all CSS and SVG: groups scale with the margin, and the lines between them stretch
// with the rows, so it follows the content without a script.

// Drawing units, measured outwards from the text.
const WIDTH = 1200;
const HUB_X = 46;
const CARD = { width: 178, height: 76, gap: 13 };

// `from` is the main agent when absent, else the worker that started this one. `peers` are pairs
// that message each other.
const TRIO = {
  height: 400, hub: 205,
  workers: [
    { x: 236, y: 74, state: "ok", card: true },
    { x: 158, y: 212, state: "busy" },
    { x: 262, y: 330, state: "ask", card: true },
    { x: 560, y: 186, state: "busy", card: true, from: 0 },
    { x: 640, y: 352, state: "ok", from: 2 },
    { x: 880, y: 84, state: "ok", card: true, from: 3 },
    { x: 860, y: 300, state: "busy", card: true, from: 4 },
  ],
  peers: [[0, 1], [3, 4]],
};
const PAIR = {
  height: 290, hub: 120,
  workers: [
    { x: 118, y: 40, state: "ask" },
    { x: 300, y: 72, state: "busy", card: true },
    { x: 204, y: 222, state: "ok", card: true },
    { x: 640, y: 48, state: "ask", card: true, from: 1 },
    { x: 560, y: 210, state: "busy", card: true, from: 2 },
    { x: 940, y: 168, state: "ok", card: true, from: 4 },
  ],
  peers: [[0, 1], [3, 4]],
};
const CHAIN = {
  height: 290, hub: 170,
  workers: [
    { x: 214, y: 62, state: "ask", card: true },
    { x: 136, y: 238, state: "ok" },
    { x: 372, y: 200, state: "busy", card: true },
    { x: 540, y: 70, state: "ok", card: true, from: 0 },
    { x: 700, y: 226, state: "ask", card: true, from: 2 },
    { x: 900, y: 96, state: "busy", card: true, from: 3 },
  ],
  peers: [[1, 2], [3, 4]],
};

// The groups beside each row, and how the spare height is shared around them.
const ROWS = [
  { left: { groups: [CHAIN, TRIO, PAIR], share: [3, 2, 4, 2] }, right: { groups: [TRIO, PAIR, CHAIN], share: [1, 3, 2, 2] } },
  { left: { groups: [CHAIN], share: [2, 1] }, right: { groups: [PAIR], share: [1, 1] } },
  { left: { groups: [PAIR], share: [1, 1] }, right: { groups: [CHAIN], share: [1, 2] } },
];

/** The artwork beside one row, on both sides. */
export function gutter(position, rows) {
  return ["left", "right"].map((side) => margin(side, position, rows)).join("\n");
}

function margin(side, position, rows) {
  const { groups, share } = ROWS[position][side];
  const strand = (i) => {
    const edge = !position && !i ? " start" : position === rows - 1 && i === groups.length ? " end" : "";
    return `<i class="strand${edge}" style="flex-grow:${share[i]}"></i>`;
  };
  const art = groups.map((group, i) => strand(i) + flight(group, position * 2 + i + (side === "left" ? 1 : 0)));
  return `<div class="gutter ${side}" aria-hidden="true">${art.join("")}${strand(groups.length)}</div>`;
}

/** A line with a kite string's sag. */
function string([x0, y0], [x1, y1]) {
  const sag = Math.hypot(x1 - x0, y1 - y0) * 0.13;
  return `M${x0} ${y0}Q${Math.round((x0 + x1) / 2)} ${Math.round((y0 + y1) / 2 + sag)} ${x1} ${y1}`;
}

function flight({ height, hub, workers, peers }, order) {
  const mooring = [HUB_X, hub];
  const place = ({ x, y }) => [x, y];
  const tail = ({ x, y, card }) => [card ? x + CARD.gap + CARD.width : x, y];
  const strings = workers.map((worker) =>
    string(worker.from === undefined ? mooring : tail(workers[worker.from]), place(worker)),
  );
  const pulses = workers.map(({ state }, i) =>
    `<circle class="report ${state}" r="3" style="offset-path:path('${strings[i]}');--wait:${((i * 1.7 + order * 1.1) % 11).toFixed(1)}s"/>`,
  );
  return `<svg viewBox="0 0 ${WIDTH} ${height}">
<path class="wire" d="M0 ${hub}H${HUB_X}M${HUB_X} 0V${height}${strings.join("")}"/>
<path class="wire peer-wire" d="${peers.map(([a, b]) => string(place(workers[a]), place(workers[b]))).join("")}"/>
${workers.map((worker, i) => (worker.card ? turn(worker, order + i) : "")).join("")}
${workers.map(({ x, y, state }) => `<circle class="node ${state}" cx="${x}" cy="${y}" r="6"/>`).join("")}
${pulses.join("")}
<circle class="hub" cx="${HUB_X}" cy="${hub}" r="10"/></svg>`;
}

// Line lengths in a miniature turn, as shares of its width. Each turn starts at another line.
const LINES = [0.82, 0.58, 0.74, 0.4, 0.88, 0.66, 0.5];

/** A worker's turn in miniature: its lines, then a steer, a running tool or a permission request. */
function turn({ x, y, state }, order) {
  const inner = CARD.width - 24;
  const bar = (left, top, width, name) =>
    `<rect class="${name}" x="${left}" y="${top}" width="${Math.round(width)}" height="3" rx="1.5"/>`;
  const line = (i) => bar(12, 13 + i * 9, inner * LINES[(order * 3 + i) % LINES.length], "text");
  const closing = {
    ok: bar(20, 58, inner * 0.6, "said"),
    busy: [0, 1, 2].map((i) => `<circle class="said" cx="${22 + i * 9}" cy="59.5" r="2"/>`).join(""),
    ask: bar(20, 58, inner * 0.3, "said") +
      [104, 134].map((left) => `<rect class="said" x="${left}" y="55" width="24" height="9" rx="3"/>`).join(""),
  };
  return `<g class="turn ${state}" transform="translate(${x + CARD.gap} ${y - CARD.height / 2})">
<rect class="card" width="${CARD.width}" height="${CARD.height}" rx="7"/><g class="lines">${[0, 1, 2, 3].map(line).join("")}
<rect class="notice" x="10" y="50" width="${inner + 4}" height="19" rx="4"/>${closing[state]}</g></g>`;
}

export const gutterStyles = `
.gutter { display: none; }
@media screen and (min-width: 80rem) {
  .gutter {
    position: absolute; top: 0; bottom: -1px; left: 100%; width: calc(50vw - 50%); overflow-x: clip;
    display: flex; flex-direction: column; pointer-events: none;
    --art: clamp(720px, 120%, 1160px);
    --wire: light-dark(oklch(52% .075 var(--hue) / .5), oklch(76% .085 var(--hue) / .46));
    --ink-line: light-dark(oklch(42% .03 var(--hue) / .3), oklch(80% .03 var(--hue) / .3));
    mask-image: linear-gradient(to right, #000 58%, rgb(0 0 0 / .4) 82%, transparent);
  }
  .gutter.left { left: auto; right: 100%; transform: scaleX(-1); }
  .gutter.left .lines { transform: translateX(${CARD.width}px) scaleX(-1); }
  .gutter svg { flex: none; display: block; width: var(--art); height: auto; overflow: visible; }
  .strand {
    flex: 1 1 0; width: var(--art);
    background: linear-gradient(var(--wire) 0 0) calc(${((HUB_X / WIDTH) * 100).toFixed(3)}% - .5px) 0 / 1px 100% no-repeat;
  }
  .strand.start { mask-image: linear-gradient(transparent, #000); }
  .strand.end { mask-image: linear-gradient(#000, transparent); }
  .wire { fill: none; stroke: var(--wire); stroke-width: 1; vector-effect: non-scaling-stroke; }
  .peer-wire { stroke-dasharray: 3 4; }
  .node { fill: var(--page); stroke: currentColor; stroke-width: 2.2; }
  .hub { fill: var(--brand); stroke: var(--page); stroke-width: 4; }
  .card { fill: color-mix(in oklch, var(--surface) 70%, var(--page)); stroke: var(--wire); vector-effect: non-scaling-stroke; }
  .text { fill: var(--ink-line); }
  .notice { fill: currentColor; opacity: .16; }
  .said { fill: currentColor; opacity: .85; }
  .report { fill: currentColor; opacity: 0; }
}
@media screen and (min-width: 96rem) {
  .gutter { mask-image: linear-gradient(to right, #000 50%, rgb(0 0 0 / .6) 72%, rgb(0 0 0 / .2) 88%, transparent); }
}
@media screen and (min-width: 80rem) and (prefers-reduced-motion: no-preference) {
  .report { animation: report 12s linear var(--wait) infinite; }
  @keyframes report {
    0% { offset-distance: 100%; opacity: 0; }
    3%, 15% { opacity: .8; }
    18%, 100% { offset-distance: 0%; opacity: 0; }
  }
}
`;
