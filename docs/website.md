# Website

One zero-dependency Cloudflare Worker, `telra-site`, serves <https://telra.edudar.dev>.

- `site/worker.js`: routing. `/` and `/index.html` serve the landing page, other paths
  return `404`, and methods other than `GET` and `HEAD` return `405`. There are no installer
  routes (see [releasing.md](releasing.md#distribution-channels)).
- `site/page.js`: the page, with `assets/logo.svg` inlined.
- `site/wrangler.json`: Worker name, custom domain and preview settings.

The page states that Telra is not public yet; remove that note with the first public
release.

## Tests

```bash
node --test site/worker.test.mjs
```

The tests also check that the page's commands appear in the README, and that its Node.js
requirement and icon match `package.json` and `assets/logo.svg`. CI and Cloudflare Workers
Builds run them.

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
