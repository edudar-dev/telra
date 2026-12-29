// Inlines assets/logo.svg so the page makes no further requests; a test keeps the two in step.
const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
<rect width="128" height="128" fill="#282105" />
<g stroke="#edebe2" stroke-width="4.2" stroke-linecap="butt">
<line x1="50.67" y1="75.59" x2="35" y2="58.06" />
<line x1="64" y1="70.5" x2="64" y2="44.5" />
<line x1="77.33" y1="75.59" x2="93" y2="58.06" />
<line x1="38.32" y1="42.49" x2="51.68" y2="36.51" />
</g>
<circle cx="26" cy="48" r="9.5" fill="#edebe2" />
<circle cx="64" cy="31" r="9.5" fill="#edebe2" />
<circle cx="102" cy="48" r="9.5" fill="#edebe2" />
<circle cx="64" cy="90.5" r="16" fill="#bdaa62" />
</svg>`;
const ICON = "data:image/svg+xml," + encodeURIComponent(LOGO);

export const landingPage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Telra: steerable worker agents for Antigravity</title>
<meta name="description" content="An Antigravity plugin that spawns agy acp workers with their own model and effort, and lets you watch, approve and steer them from one sidebar.">
<link rel="icon" href="${ICON}">
<style>
:root{--hue:95;color-scheme:light dark;--page:oklch(97.5% .01 var(--hue));--code:oklch(94% .014 var(--hue));--border:oklch(87% .016 var(--hue));--text:oklch(22% .02 var(--hue));--muted:oklch(48% .02 var(--hue));--link:oklch(45% .09 var(--hue));--brand:oklch(74% .095 var(--hue))}
@media (prefers-color-scheme:dark){:root{--page:oklch(15% .014 var(--hue));--code:oklch(12% .012 var(--hue));--border:oklch(29% .02 var(--hue));--text:oklch(93% .01 var(--hue));--muted:oklch(68% .018 var(--hue));--link:oklch(76% .095 var(--hue))}}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--text);font:1rem/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif}
main,footer{width:min(91%,62rem);margin:auto}
a{color:var(--link);text-underline-offset:.23rem}
header{display:flex;flex-wrap:wrap;align-items:center;gap:1rem;border-top:5px solid var(--text);border-bottom:3px double var(--text);padding:1.2rem 0}
header img{width:3rem;height:3rem;border-radius:16%}
h1{margin:0;font:bold clamp(2.4rem,5vw,3.5rem)/1 Georgia,serif;letter-spacing:-.05em}
header span{font:italic 1.15rem/1.5 Georgia,serif;color:var(--link)}
h2{margin:0 0 .8rem;font:normal 1.85rem/1.15 Georgia,serif;letter-spacing:-.03em}
section{padding:1.7rem 0;border-bottom:1px solid var(--text)}
code,pre{font-family:ui-monospace,Menlo,Consolas,monospace;overflow-wrap:anywhere}
code{font-size:.91em}
pre{font-size:.86rem;background:var(--code);border-left:3px solid var(--brand);padding:.75rem 1rem;white-space:pre-wrap}
pre code{font-size:inherit;user-select:all}
ul{padding-left:1.1rem;margin:0}
li{margin-bottom:.45rem}
.note{color:var(--muted)}
footer{padding:1.4rem 0 2.5rem;font-size:.88rem;color:var(--muted)}
</style>
</head>
<body>
<main>
<header><img src="${ICON}" alt=""><h1>telra</h1><span>Worker agents you can watch and steer.</span></header>
<section>
<p>Telra is an Antigravity Desktop plugin. The main agent spawns isolated <code>agy acp</code> worker sessions, each with its own model, effort and mode, and one sidebar shows their output, asks you for permissions and lets you steer them mid-turn.</p>
</section>
<section>
<h2>What it does</h2>
<ul>
<li><strong>Per-worker settings:</strong> model, thought level and mode, set at spawn or changed live.</li>
<li><strong>One sidebar:</strong> streaming thoughts, tool calls and diffs, context usage, permission cards and interruption.</li>
<li><strong>Handoffs:</strong> workers message each other and the main agent by <code>@name</code>.</li>
<li><strong>Scoped to the conversation:</strong> workers stay with the conversation that spawned them.</li>
<li><strong>Quiet waiting:</strong> <code>telra-ctl wait</code> blocks until workers finish or need attention, without spending main-agent tokens.</li>
</ul>
</section>
<section>
<h2>Install</h2>
<p class="note">Telra is not public yet: these commands will work once the repository and its first release are published.</p>
<p>Add this address as a marketplace in Antigravity's plugin manager, then install <strong>telra</strong> from it:</p>
<pre><code>https://github.com/edudar-dev/telra/releases/latest/download/marketplace.json</code></pre>
<p>Or install the current <code>main</code> branch directly:</p>
<pre><code>agy plugin install https://github.com/edudar-dev/telra</code></pre>
<p>Requires Node.js <code>^22.18.0 || &gt;=23.6.0</code> and the <code>agy</code> CLI. Windows support is not yet tested end-to-end in Antigravity Desktop.</p>
</section>
</main>
<footer>MIT licensed. By <a href="https://github.com/edudar">Eduard Dudar</a>.</footer>
</body>
</html>
`;
