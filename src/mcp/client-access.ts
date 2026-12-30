import { UI_MIME_TYPE } from "../types.ts";

const UI_EXTENSION_ID = "io.modelcontextprotocol/ui";

/**
 * What a `telra_workers` client may reach:
 * - `sidebar-host`: renders MCP Apps, so it also gets the app-only tools.
 * - `plain`: model-visible tools only.
 * - `worker`: nothing; workers have `telra_bus`.
 */
export type ClientAccess = "sidebar-host" | "plain" | "worker";

/**
 * Whether a client's `capabilities`, from `initialize` or a stateless request, declare
 * the MCP Apps UI extension. A host that renders apps is the only one that honors
 * `_meta.ui.visibility`.
 */
export function declaresUiSupport(params: Record<string, unknown>): boolean {
  const capabilities = params.capabilities as
    | { extensions?: Record<string, { mimeTypes?: unknown } | undefined> }
    | undefined;
  const mimeTypes = capabilities?.extensions?.[UI_EXTENSION_ID]?.mimeTypes;
  return Array.isArray(mimeTypes) && mimeTypes.includes(UI_MIME_TYPE);
}
