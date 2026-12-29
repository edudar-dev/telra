// The telra.edudar.dev Worker: one landing page, naming the latest release. See docs/website.md.
import { landingPage } from "./page.js";

const PAGE_PATHS = new Set(["/", "/index.html"]);
const METHODS = ["GET", "HEAD"];
const CACHE_SECONDS = 300;
const RELEASES = "https://github.com/edudar-dev/telra/releases";
const TAG_PATTERN = /^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/;
const LOOKUP_TIMEOUT_MS = 2000;
const EDGE_CACHE = { cacheTtl: CACHE_SECONDS, cacheEverything: true };

// GitHub redirects "latest" to the tagged release without using the rate-limited REST API.
// The redirect is read rather than followed because only it names the tag.
async function latestTag() {
  try {
    const response = await fetch(`${RELEASES}/latest`, {
      redirect: "manual",
      cf: EDGE_CACHE,
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    const location = response.headers.get("location") ?? "";
    const prefix = `${RELEASES}/tag/`;
    const tag = location.slice(prefix.length);
    const redirected = response.status >= 300 && response.status < 400;
    if (redirected && location.startsWith(prefix) && TAG_PATTERN.test(tag)) return tag;
    console.warn("No valid latest-release redirect", response.status);
  } catch (error) {
    console.warn("Latest release unavailable", error);
  }
  // The page is still useful without a version, so a failed lookup only omits it.
  return undefined;
}

export default {
  async fetch(request) {
    if (!METHODS.includes(request.method)) {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { allow: METHODS.join(", ") },
      });
    }
    if (!PAGE_PATHS.has(new URL(request.url).pathname)) {
      return new Response("Not Found", { status: 404 });
    }
    return new Response(landingPage(await latestTag()), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": `public, max-age=${CACHE_SECONDS}`,
      },
    });
  },
};
