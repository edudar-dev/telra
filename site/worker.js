// The telra.edudar.dev Worker: one static landing page. See docs/website.md.
import { landingPage } from "./page.js";

const PAGE_PATHS = new Set(["/", "/index.html"]);
const METHODS = ["GET", "HEAD"];
const CACHE_SECONDS = 300;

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
    return new Response(landingPage, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": `public, max-age=${CACHE_SECONDS}`,
      },
    });
  },
};
