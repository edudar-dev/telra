import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assembleSidebarHtml } from "../../src/sidebar-html.ts";
import { createSidebarHarness } from "../helpers/sidebar-harness.ts";

describe("sidebar fonts and typography", () => {
  it("derives inline code accent and file-ref color from host SEP-1865 tokens and binds typography variables", () => {
    const html = assembleSidebarHtml();
    assert.match(
      html,
      /--code-fg:\s*var\(--color-text-code,\s*color-mix\(in oklab,\s*var\(--accent\)/,
    );
    assert.match(html, /--file-ref-fg:\s*var\(--color-text-link,\s*var\(--color-text-info,/);
    assert.match(html, /--text-md:\s*var\(--font-text-md-size,/);
    assert.match(html, /--text-md-lh:\s*var\(--font-text-md-line-height,/);
    assert.match(html, /--fw-semibold:\s*var\(--font-weight-semibold,/);
    assert.match(
      html,
      /\.msg-card\.user\s*\{[^}]*align-self:\s*flex-end[^}]*border-radius:\s*18px/s,
    );
    assert.match(html, /function ensureWebFonts\(/);
    assert.match(html, /--font:\s*var\(--font-sans,\s*"Google Sans"/);
    assert.match(html, /--mono:\s*var\(--font-mono,\s*"Google Sans Code"/);
  });

  it("manages #telra-web-fonts dynamically across host fonts and variable updates", async () => {
    const harness = createSidebarHarness();
    const getFontLinks = () => harness.headChildren.filter((c) => c.id === "telra-web-fonts");
    const sendContext = (hostContext: Record<string, unknown>) => {
      harness.sendFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: hostContext,
      });
    };

    // Default init without host font CSS or variables loads Google Sans + Google Sans Code
    await harness.answerInit({
      hostCapabilities: {},
      hostContext: { theme: "dark", styles: { variables: {} } },
    });
    assert.equal(getFontLinks().length, 1);
    const initialHref = String(
      (getFontLinks()[0] as { getAttribute: (k: string) => string }).getAttribute("href"),
    );
    assert.match(initialHref, /^https:\/\/fonts\.googleapis\.com\/css2\?/);
    const initialParams = new URL(initialHref).searchParams.getAll("family");
    assert.deepEqual(initialParams, [
      "Google Sans:wght@400;500;600;700",
      "Google Sans Code:wght@400;500;600",
    ]);

    // Whitespace-only and non-string font variables still fall back to defaults
    sendContext({
      styles: { variables: { "--font-sans": "   ", "--font-mono": 42 } },
    });
    assert.equal(getFontLinks().length, 1);
    const fallbackHref = String(
      (getFontLinks()[0] as { getAttribute: (k: string) => string }).getAttribute("href"),
    );
    assert.deepEqual(new URL(fallbackHref).searchParams.getAll("family"), [
      "Google Sans:wght@400;500;600;700",
      "Google Sans Code:wght@400;500;600",
    ]);

    // "Google Sans Flex" loads Google Sans Flex (not Google Sans) in place without duplicating
    sendContext({
      styles: {
        variables: {
          "--font-sans": '"Google Sans Flex", system-ui',
          "--font-mono": '"JetBrains Mono", monospace',
        },
      },
    });
    assert.equal(getFontLinks().length, 1);
    const flexHref = String(
      (getFontLinks()[0] as { getAttribute: (k: string) => string }).getAttribute("href"),
    );
    assert.deepEqual(new URL(flexHref).searchParams.getAll("family"), [
      "Google Sans Flex:wght@400;500;600;700",
    ]);

    // Exact "Inter" matches, while "Inter Tight" does not
    sendContext({
      styles: {
        variables: {
          "--font-sans": '"Inter", sans-serif',
          "--font-mono": '"Menlo", monospace',
        },
      },
    });
    assert.equal(getFontLinks().length, 1);
    const interHref = String(
      (getFontLinks()[0] as { getAttribute: (k: string) => string }).getAttribute("href"),
    );
    assert.deepEqual(new URL(interHref).searchParams.getAll("family"), [
      "Inter:wght@400;500;600;700",
    ]);

    sendContext({
      styles: {
        variables: {
          "--font-sans": '"Inter Tight", sans-serif',
          "--font-mono": '"Menlo", monospace',
        },
      },
    });
    assert.equal(getFontLinks().length, 0);

    // Re-adding default styles creates #telra-web-fonts, and adding host CSS fonts removes it
    sendContext({ styles: { variables: {} } });
    assert.equal(getFontLinks().length, 1);
    sendContext({
      styles: {
        css: { fonts: "@font-face { font-family: 'Host'; src: local('Arial'); }" },
      },
    });
    assert.equal(getFontLinks().length, 0);
  });
});
