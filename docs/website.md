# Website

One zero-dependency Cloudflare Worker, `telra-site`, serves <https://telra.edudar.dev>.

- `site/worker.js`: routing. `/` and `/index.html` serve the landing page, other paths
  return `404`, and methods other than `GET` and `HEAD` return `405`. There are no installer
  routes (see [releasing.md](releasing.md#distribution-channels)). Files under
  `site/public/` are served as static assets before the Worker runs.
- `site/page.js`: the page's copy, with `assets/logo.svg` inlined.
- `site/edition.js`: the newspaper layout shared with rolane.edudar.dev and
  covane.edudar.dev.
- `site/banner.js`: the headline's scenery. `site/crew.js` holds the agent sprites and the
  demo workers, and `site/pixels.js` turns rows of letters into SVG paths. All artwork is
  inline and decorative, and its motion stops under `prefers-reduced-motion`.
- `site/sidebar.js`: the sidebar's place in the page. See [the demo](#sidebar-demo).
- `site/how.js`: How it works, with the example `spawn_worker` calls and waiting modes.
  Tests keep them in step with `src/` and the demo workers.
- `site/gutters.js`: artwork in both margins from 80rem, in CSS and SVG alone. Its `ROWS`
  needs one entry for each page row.
- `site/wrangler.json`: Worker name, custom domain and preview settings.

The masthead shows the latest release tag. The Worker reads it from the redirect of
GitHub's `releases/latest` address, waits at most two seconds, and shows no version when
the lookup fails or the tag does not look like one.

## Sidebar demo

The page runs the real sidebar, built from `ui/`, in an iframe on demo data.
`site/build-demo.mjs` writes `site/public/demo/sidebar.html` and `host.js`, which are not
committed. `host.js` is `site/demo-host.js`, which plays the sidebar's host in the browser,
below the workers and events from `test/e2e/fixtures.ts`. Wrangler runs the build before
`dev`, `deploy` and `preview` (`build.command` in `site/wrangler.json`).

The sidebar loads when the visitor scrolls near it and sends nothing outside the page.
Without scripts, the page shows `site/public/demo/sidebar-light.png` or `sidebar-dark.png`.
Refresh those after a visible change to the sidebar or its demo data:

```bash
npm run screenshots:site
```

The deployed demo is built from `main`, which can be ahead of the latest release.

## Tests

```bash
node --test site/worker.test.mjs
npx playwright test site
```

The second command drives the demo in a browser. The first checks the version lookup against a stubbed `fetch`, the demo build, that index links reach
an ID, that the page's only script is the demo host, that its commands appear in the README, and that its
Node.js requirement and icon match `package.json` and `assets/logo.svg`. CI and Cloudflare
Workers Builds run them; CI also runs the browser tests.

## Deploying

Cloudflare Workers Builds deploys on pushes to `main` that touch the include paths; no
Cloudflare token is stored in GitHub. Workers Builds does not wait for GitHub Actions, so
the pull request checks gate merges.

Build settings, held in Cloudflare:

| Setting         | Value                                              |
| --------------- | -------------------------------------------------- |
| Root directory  | `/`                                                |
| Include paths   | `site/*`, `ui/*`, `src/sidebar-html.ts`, `src/version.ts`, `test/e2e/fixtures.ts` |
| Build cache     | Off                                                |
| Build command   | `node --test site/worker.test.mjs`                 |
| Deploy command  | `npx wrangler deploy --config site/wrangler.json`  |
| Preview command | `npx wrangler preview --config site/wrangler.json` |

A pull request that touches the include paths gets a preview deployment, linked in a
comment on it. Cloudflare Access limits previews to members of the Cloudflare account.
