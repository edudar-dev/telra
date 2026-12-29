// The real Telra sidebar, run by demo-host.js. Without scripts, a screenshot of it.
import { WORKERS } from "./crew.js";

export const SCREENSHOT = { width: 512, height: 720 };
const ALT =
  "The Telra sidebar: a tab for each of three workers, the auth-auditor worker’s turn and a box to steer it.";

export const sidebar = `<section id="sidebar">
<div class="sidebar-head"><h2>One sidebar</h2><span class="note">Demo data<button type="button" id="demo-reset" hidden>Start over</button></span></div>
<div class="pane">
<picture><source srcset="demo/sidebar-dark.png" media="(prefers-color-scheme: dark)">
<img src="demo/sidebar-light.png" width="${SCREENSHOT.width}" height="${SCREENSHOT.height}" alt="${ALT}"></picture>
</div>
<div hidden>
${WORKERS.map(({ id }, i) => `<input type="radio" name="worker" id="worker-${id}" autocomplete="off"${i ? "" : " checked"}>`).join("\n")}
<input type="checkbox" id="db-answered" autocomplete="off">
</div>
<ul class="legend">
<li><b>Steer mid-turn.</b> Message <code>ui-polisher</code> while it works. The sidebar marks your
message <i>applied</i> once the worker picks it up.</li>
<li><b>Hand off by name.</b> Start a message with <code>@</code> to send it to another worker or
to the main agent.</li>
<li><b>Approve or deny.</b> <code>db-migrator</code> stops at a permission card until you
answer it.</li>
</ul>
<script src="demo/host.js" defer></script>
</section>`;

export const sidebarStyles = `
.sidebar-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; column-gap: 1rem; }
#demo-reset {
  font: inherit; color: var(--link); background: none; border: 0; padding: .6rem 0 .6rem .9rem; cursor: pointer;
  text-decoration: underline; text-underline-offset: .2rem;
}
.pane {
  position: relative; height: ${SCREENSHOT.height}px; border: 1px solid var(--border); border-radius: .5rem; overflow: hidden;
  background: light-dark(#fff, #0e0e0e); box-shadow: 0 10px 28px oklch(25% .045 var(--hue) / .1);
}
.pane img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: top; }
.pane iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; opacity: 0; }
.pane.live iframe { opacity: 1; }
.pane.live picture { visibility: hidden; }
.legend { margin-top: 1rem; font-size: .94rem; }
@media screen {
  ${WORKERS.map(({ id }) => `main:has(#worker-${id}:not(:checked)) [data-worker="${id}"] { display: none; }`).join("\n  ")}
}
@media print { .pane iframe { display: none; } .pane.live picture { visibility: visible; } }
`;
