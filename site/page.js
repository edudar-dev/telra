// The landing page's own copy, laid out by the shared edition.
import { edition } from "./edition.js";

const REPOSITORY = "https://github.com/edudar-dev/telra";
const HUE = 95;

// Inlines assets/logo.svg so the page makes no further requests; a test keeps the two in step.
const LOGO = `<svg class="icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" aria-hidden="true">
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

const LINKS = `
<a href="${REPOSITORY}#readme" aria-label="Docs" title="Docs">
<svg class="mobile-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 6C9 4 5 4 2 5v14c3-1 7-1 10 1 3-2 7-2 10-1V5c-3-1-7-1-10 1v14"/></svg><span>Docs</span></a>
<a href="${REPOSITORY}/releases" aria-label="Releases" title="Releases">
<svg class="mobile-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M3 3h9l9 9a2 2 0 0 1 0 2.8L14.8 21a2 2 0 0 1-2.8 0l-9-9z M8 7a1 1 0 1 0 0 2 1 1 0 1 0 0-2"/></svg><span>Releases</span></a>
<a href="${REPOSITORY}" aria-label="GitHub" title="GitHub">
<svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
<path d="M12 0a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2.3c-3.34.72-4.04-1.42-4.04-1.42-.55-1.39-1.34-1.76-1.34-1.76-1.09-.74.08-.73.08-.73 1.21.08 1.84 1.24 1.84 1.24 1.07 1.83 2.81 1.3 3.5.99.1-.78.41-1.31.76-1.61-2.67-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.12-.3-.54-1.52.12-3.18 0 0 1.01-.32 3.3 1.23a11.5 11.5 0 0 1 6.01 0c2.29-1.55 3.3-1.23 3.3-1.23.66 1.66.24 2.88.12 3.18a4.63 4.63 0 0 1 1.24 3.22c0 4.61-2.81 5.62-5.48 5.92.43.37.81 1.1.81 2.22v3.38c0 .32.22.71.83.59A12 12 0 0 0 12 0Z"/>
</svg><span>GitHub</span></a>`;

const BANNER = `<div class="spread">
<h2>Send agents to work.<br><em>Steer them mid-turn.</em></h2>
</div>`;

const HOW_IT_WORKS = `<section id="how">
<h2>How it works</h2>
<p>Telra is a plugin for Antigravity Desktop. The main agent starts workers, each an isolated
<code>agy acp</code> session with its own model, effort and mode. You follow and steer all of
them from one sidebar.</p>
</section>`;

const WHAT_IT_DOES = `<section>
<h2>What it does</h2>
<ul>
<li><b>Per-worker settings:</b> model, thought level and mode, set at spawn or changed live.</li>
<li><b>One sidebar:</b> streaming thoughts, tool calls and diffs, context usage, permission cards
and interruption.</li>
<li><b>Handoffs:</b> workers message each other and the main agent by <code>@name</code>.</li>
<li><b>Scoped to the conversation:</b> workers stay with the conversation that started them.</li>
<li><b>Quiet waiting:</b> <code>telra-ctl wait</code> blocks without spending main-agent
tokens.</li>
</ul>
</section>`;

const INSTALL = `<section id="install">
<h2>Install</h2>
<div class="methods" role="group" aria-label="Installation method">
<input type="radio" name="method" id="marketplace" checked><label for="marketplace">Marketplace</label>
<div>
<p>Add this address as a marketplace in Antigravity’s plugin manager, then install
<strong>telra</strong> from it.</p>
<pre><code>https://github.com/edudar-dev/telra/releases/latest/download/marketplace.json</code></pre>
<p class="note">Installs the latest release. The catalog pins the download by its SHA-256.</p>
</div>
<input type="radio" name="method" id="github"><label for="github">GitHub</label>
<div>
<p>Install the current <code>main</code> branch, which may be ahead of the latest release.</p>
<pre><code>agy plugin install https://github.com/edudar-dev/telra</code></pre>
</div>
</div>
<details>
<summary>Upgrade</summary>
<p>Install again the way you did the first time. Then stop the old background daemon, which
ends running workers; the next call starts the new one.</p>
<pre><code>~/.gemini/config/plugins/telra/bin/telra-ctl stop-daemon</code></pre>
</details>
<details>
<summary>Uninstall</summary>
<pre><code>~/.gemini/config/plugins/telra/bin/telra-ctl stop-daemon
agy plugin uninstall telra
rm -f ~/.local/bin/telra-ctl</code></pre>
</details>
</section>`;

const QUICK_START = `<section id="quick-start">
<h2>Quick start</h2>
<p>Open <strong>Telra</strong> from the + menu in an Antigravity conversation. Antigravity doesn’t
open plugin panes by itself. Then ask the main agent for workers:</p>
<blockquote>Start two Telra workers: one to audit the auth middleware, and one to write
tests for it. Wait for both, then summarise what changed.</blockquote>
<p>Each worker gets a tab in the sidebar. Pick one to read its turn, type to steer it, and
answer permission requests as they appear.</p>
<details>
<summary>Allow <code>telra-ctl</code> once</summary>
<p>Put it on your <code>PATH</code>, so that Antigravity can allow a single command prefix.</p>
<pre><code>mkdir -p ~/.local/bin &amp;&amp; ln -sf ~/.gemini/config/plugins/telra/bin/telra-ctl ~/.local/bin/telra-ctl</code></pre>
</details>
</section>`;

const REQUIREMENTS = `<section>
<h2>Requirements</h2>
<ul>
<li>Antigravity Desktop and its <code>agy</code> CLI</li>
<li>Node.js <code>^22.18.0 || &gt;=23.6.0</code></li>
<li><code>bash</code></li>
</ul>
</section>
<section>
<h2>Good to know</h2>
<p><b>Scope</b> Workers belong to the conversation that started them.</p>
<p><b>Nesting</b> A worker can start its own workers, two levels deep by default and never in a
more permissive mode than its own.</p>
<p><b>Local</b> Workers run through a background process on your machine that only your user
account can use.</p>
<p><b>Windows</b> Untested. It needs <code>bash</code> from Git for Windows or WSL.</p>
</section>`;

const STYLES = `
.spread { padding: 2.8rem 0; border-bottom: 1px solid var(--text); }
.spread h2 { margin: 0; font: bold clamp(1.7rem, 4.3vw, 57px)/1.04 var(--serif); letter-spacing: -.05em; }
.spread em { font-weight: 400; color: var(--link); }
blockquote {
  margin: .55rem 0 1rem; padding: .8rem 1rem; background: var(--code); border-left: 3px solid var(--brand);
  font: italic 1.08rem/1.5 var(--serif);
}
.methods + details { margin-top: 1.2rem; }
#requirements h2 { font-size: 1.55rem; }
#requirements p, #requirements li { font-size: .93rem; }
#requirements b { margin-right: .5rem; }
`;

/** Render the landing page with the latest validated release tag, when available. */
export const landingPage = (tag) =>
  edition({
    name: "Telra",
    hue: HUE,
    icon: LOGO,
    favicon: `data:image/svg+xml,${encodeURIComponent(LOGO)}`,
    tagline: "steerable worker agents for Antigravity",
    description:
      "An Antigravity plugin that starts agy acp workers with their own model and effort, and lets you watch, approve and steer them from one sidebar.",
    banner: BANNER,
    styles: STYLES,
    links: LINKS,
    index: [
      ["how", "How it works"],
      ["install", "Install"],
      ["quick-start", "Quick start"],
      ["requirements", "Requirements"],
    ],
    version: tag ? `<a class="version" href="${REPOSITORY}/releases/tag/${tag}">${tag}</a>` : "",
    rows: [
      { content: `${HOW_IT_WORKS}\n${WHAT_IT_DOES}` },
      { content: `${INSTALL}\n${QUICK_START}` },
      { id: "requirements", content: REQUIREMENTS },
    ],
    footer: `MIT license. <a href="${REPOSITORY}">edudar-dev/telra</a>`,
  });
