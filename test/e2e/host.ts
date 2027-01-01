import { expect, type FrameLocator, type Page } from "@playwright/test";
import { assembleSidebarHtml } from "../../src/sidebar-html.ts";
import {
  DEFAULT_HOST_CAPABILITIES,
  FIXED_NOW_MS,
  type MockPollPayload,
  makePollPayload,
} from "./fixtures.ts";

// Pinned so screenshots do not depend on the package version or on the commit being tagged.
export const SIDEBAR_VERSION = "0.1.0-dev";

const buildInfo = {
  version: SIDEBAR_VERSION,
  buildId: "f0b953c",
  buildDate: "2026-12-27T11:30:00.000Z",
};

export const HOST_URL = "http://telra.test/host";
export const SIDEBAR_URL = "http://telra.test/sidebar.html";

export interface RecordedHostMessage {
  jsonrpc: string;
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

export interface ToolCallResponse {
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text: string }>;
  isError?: boolean;
}

export interface MountSidebarOptions {
  host?: "codex" | "antigravity";
  hostCapabilities?: Record<string, unknown>;
  hostContext?: Record<string, unknown>;
  /** How the host answers `ui/initialize`; anything but "ok" never reaches polling. */
  initialize?: "ok" | "pending" | "error";
  initialPoll?: MockPollPayload | ((args: Record<string, unknown>) => MockPollPayload);
  onToolCall?: (
    name: string,
    args: Record<string, unknown>,
  ) => ToolCallResponse | undefined | Promise<ToolCallResponse | undefined>;
}

declare global {
  interface Window {
    __hostLog: RecordedHostMessage[];
    __pollReplies: number;
    __pendingPolls: number;
    __lastPollNeedsRepoll: boolean;
    __sendToSidebar: (msg: Record<string, unknown>) => void;
    __bridgeToolCall?: (name: string, args: Record<string, unknown>) => Promise<ToolCallResponse>;
    __hostConfig: {
      hostCapabilities: Record<string, unknown>;
      hostContext: Record<string, unknown>;
      initialize: "ok" | "pending" | "error";
    };
  }
}

function buildHostHtml(
  hostCapabilities: Record<string, unknown>,
  hostContext: Record<string, unknown>,
  initialize: "ok" | "pending" | "error",
): string {
  const safeCfg = JSON.stringify({ hostCapabilities, hostContext, initialize }).replace(
    /</g,
    "\\u003c",
  );
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Telra SEP-1865 Test Host</title>
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: transparent;
    }
    iframe {
      display: block;
      width: 100%;
      height: 100%;
      border: 0;
    }
  </style>
</head>
<body>
  <iframe id="sidebar-frame" src="${SIDEBAR_URL}"></iframe>
  <script>
    window.__hostLog = [];
    window.__pollReplies = 0;
    window.__pendingPolls = 0;
    window.__lastPollNeedsRepoll = false;
    window.__hostConfig = ${safeCfg};
    const frame = document.getElementById("sidebar-frame");

    window.__sendToSidebar = (msg) => {
      if (frame && frame.contentWindow) {
        frame.contentWindow.postMessage(msg, "*");
      }
    };

    window.addEventListener("message", async (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || !msg.method) return;
      window.__hostLog.push(msg);

      if (msg.method === "ui/initialize" && msg.id !== undefined) {
        if (window.__hostConfig.initialize === "pending") return;
        if (window.__hostConfig.initialize === "error") {
          window.__sendToSidebar({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: "bridge timeout" },
          });
          return;
        }
        window.__sendToSidebar({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            hostCapabilities: window.__hostConfig.hostCapabilities,
            hostContext: window.__hostConfig.hostContext,
          },
        });
        return;
      }

      if (msg.method === "tools/call" && msg.id !== undefined) {
        const name = msg.params && msg.params.name;
        const args = (msg.params && msg.params.arguments) || {};
        const isPoll = name === "poll_events" || name === "list_workers";
        if (isPoll) window.__pendingPolls += 1;
        try {
          const result = await window.__bridgeToolCall(name, args);
          if (isPoll) {
            const reqConv = typeof args.conversation_id === "string" ? args.conversation_id : "";
            const sc = result && result.structuredContent;
            const respConv = sc && typeof sc.conversation_id === "string" ? sc.conversation_id : "";
            window.__lastPollNeedsRepoll = Boolean(respConv && respConv !== reqConv);
          }
          window.__sendToSidebar({ jsonrpc: "2.0", id: msg.id, result: result || {} });
          if (isPoll) window.__pollReplies += 1;
        } catch (err) {
          window.__sendToSidebar({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: err && err.message ? err.message : String(err) },
          });
          if (isPoll) window.__pollReplies += 1;
        } finally {
          if (isPoll) window.__pendingPolls = Math.max(0, window.__pendingPolls - 1);
        }
        return;
      }

      if ((msg.method === "ui/message" || msg.method === "ui/update-model-context") && msg.id !== undefined) {
        window.__sendToSidebar({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    });
  </script>
</body>
</html>`;
}

export interface SidebarHarness {
  frame: FrameLocator;
  consoleErrors: string[];
  pageErrors: string[];
  externalRequests: string[];
  setPollHandler: (
    next: MockPollPayload | ((args: Record<string, unknown>) => MockPollPayload),
  ) => void;
  setToolHandler: (
    next: (
      name: string,
      args: Record<string, unknown>,
    ) => ToolCallResponse | undefined | Promise<ToolCallResponse | undefined>,
  ) => void;
  sendNotification: (method: string, params: Record<string, unknown>) => Promise<void>;
  getLog: () => Promise<RecordedHostMessage[]>;
  getToolCalls: (name?: string) => Promise<Array<{ name: string; args: Record<string, unknown> }>>;
  clearLog: () => Promise<void>;
  waitForPollCount: (minCount: number) => Promise<void>;
  assertHealthy: () => void;
  assertNoHorizontalOverflow: () => Promise<void>;
}

export async function mountSidebar(
  page: Page,
  options: MountSidebarOptions = {},
): Promise<SidebarHarness> {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const externalRequests: string[] = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  await page.clock.setFixedTime(new Date(FIXED_NOW_MS));

  let pollHandler: MockPollPayload | ((args: Record<string, unknown>) => MockPollPayload) =
    options.initialPoll ?? makePollPayload();
  let customToolHandler = options.onToolCall;

  const hostCapabilities = options.hostCapabilities ?? DEFAULT_HOST_CAPABILITIES;
  const hostContext = options.hostContext ?? { theme: "dark" };
  const initialize = options.initialize ?? "ok";

  await page.route("**/*", async (route) => {
    const url = route.request().url();
    if (url === HOST_URL) {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: buildHostHtml(hostCapabilities, hostContext, initialize),
      });
      return;
    }
    if (url === SIDEBAR_URL) {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: assembleSidebarHtml(undefined, { buildInfo, host: options.host }),
      });
      return;
    }
    try {
      const parsed = new URL(url);
      if (parsed.origin === "https://fonts.googleapis.com" && parsed.pathname === "/css2") {
        await route.fulfill({
          status: 200,
          contentType: "text/css; charset=utf-8",
          body: "",
        });
        return;
      }
    } catch {
      // Fall through to abort invalid URLs.
    }
    externalRequests.push(url);
    await route.abort();
  });

  await page.exposeFunction(
    "__bridgeToolCall",
    async (name: string, args: Record<string, unknown>): Promise<ToolCallResponse> => {
      if (customToolHandler) {
        const overridden = await customToolHandler(name, args);
        if (overridden !== undefined) return overridden;
      }
      if (name === "poll_events" || name === "list_workers") {
        const payload = typeof pollHandler === "function" ? pollHandler(args) : pollHandler;
        return { structuredContent: payload as unknown as Record<string, unknown> };
      }
      return { structuredContent: { ok: true } };
    },
  );

  await page.goto(HOST_URL, { waitUntil: "domcontentloaded" });
  const frame = page.frameLocator("#sidebar-frame");

  if (initialize === "ok") {
    await page.waitForFunction(() =>
      window.__hostLog.some((m) => m.method === "ui/notifications/initialized"),
    );
    await page.waitForFunction(
      () =>
        window.__pollReplies >= 1 && window.__pendingPolls === 0 && !window.__lastPollNeedsRepoll,
    );
  } else {
    await page.waitForFunction(() => window.__hostLog.some((m) => m.method === "ui/initialize"));
  }

  const waitForPollCount = async (minCount: number): Promise<void> => {
    await page.waitForFunction(
      (n) => window.__pollReplies >= n && window.__pendingPolls === 0,
      minCount,
    );
  };

  const getLog = async (): Promise<RecordedHostMessage[]> => page.evaluate(() => window.__hostLog);

  const getToolCalls = async (
    name?: string,
  ): Promise<Array<{ name: string; args: Record<string, unknown> }>> => {
    const log = await getLog();
    return log
      .filter((m) => m.method === "tools/call")
      .map((m) => ({
        name: String(m.params?.name ?? ""),
        args: (m.params?.arguments as Record<string, unknown> | undefined) ?? {},
      }))
      .filter((c) => !name || c.name === name);
  };

  const clearLog = async (): Promise<void> => {
    await page.evaluate(() => {
      window.__hostLog = [];
    });
  };

  const sendNotification = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> => {
    await page.evaluate(
      ({ m, p }) => {
        window.__sendToSidebar({ jsonrpc: "2.0", method: m, params: p });
      },
      { m: method, p: params },
    );
  };

  const assertHealthy = (): void => {
    expect(consoleErrors, "unexpected console errors").toEqual([]);
    expect(pageErrors, "unexpected page errors").toEqual([]);
    expect(externalRequests, "unexpected external network requests").toEqual([]);
  };

  const assertNoHorizontalOverflow = async (): Promise<void> => {
    const metrics = await frame.locator("html").evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
  };

  return {
    frame,
    consoleErrors,
    pageErrors,
    externalRequests,
    setPollHandler: (next) => {
      pollHandler = next;
    },
    setToolHandler: (next) => {
      customToolHandler = next;
    },
    sendNotification,
    getLog,
    getToolCalls,
    clearLog,
    waitForPollCount,
    assertHealthy,
    assertNoHorizontalOverflow,
  };
}
