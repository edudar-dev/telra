# Website

One zero-dependency Cloudflare Worker, `telra-site`, serves <https://telra.edudar.dev>.

- `site/worker.js`: routing. `/` and `/index.html` serve the landing page, other paths
  return `404`, and methods other than `GET` and `HEAD` return `405`. There are no installer
  routes (see [releasing.md](releasing.md#distribution-channels)).
- `site/page.js`: the page's copy, with `assets/logo.svg` inlined.
- `site/edition.js`: the newspaper layout shared with rolane.edudar.dev and
  covane.edudar.dev.
- `site/banner.js`: the headline's scenery. `site/crew.js` holds the agent sprites and the
  demo workers, and `site/pixels.js` turns rows of letters into SVG paths. All artwork is
  inline and decorative, and its motion stops under `prefers-reduced-motion`.
- `site/wrangler.json`: Worker name, custom domain and preview settings.

The masthead shows the latest release tag. The Worker reads it from the redirect of
GitHub's `releases/latest` address, waits at most two seconds, and shows no version when
the lookup fails or the tag does not look like one.

## Tests

```bash
node --test site/worker.test.mjs
```

The tests also check the version lookup against a stubbed `fetch`, that index links reach
an ID, that the page has no scripts, that its commands appear in the README, and that its
Node.js requirement and icon match `package.json` and `assets/logo.svg`. CI and Cloudflare
Workers Builds run them.

## Deploying

Cloudflare Workers Builds deploys on pushes to `main` that touch `site/`; no Cloudflare
token is stored in GitHub. Workers Builds does not wait for GitHub Actions, so the pull
request checks gate merges.

Build settings, held in Cloudflare:

| Setting         | Value                                              |
| --------------- | -------------------------------------------------- |
| Root directory  | `/`                                                |
| Include paths   | `site/*`                                           |
| Build cache     | Off                                                |
| Build command   | `node --test site/worker.test.mjs`                 |
| Deploy command  | `npx wrangler deploy --config site/wrangler.json`  |
| Preview command | `npx wrangler preview --config site/wrangler.json` |

A pull request that touches `site/` gets a preview deployment, linked in a comment on it.
Cloudflare Access limits previews to members of the Cloudflare account.
