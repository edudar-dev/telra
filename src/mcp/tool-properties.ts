// Annotations and parameters that tools of both telra_workers and telra_bus share.

import type { JsonSchemaProperty, ToolAnnotations } from "./mcp-schema.ts";

export const READS_STATE: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** Hands a prompt or an approval to an agent, which may then do anything its mode allows. */
export const DRIVES_AGENT: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

/** Discards something for good, so that a repeat finds nothing left to do. */
export const REMOVES_STATE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

export const WORKER_ID_PROP: JsonSchemaProperty = {
  type: "string",
  minLength: 1,
  description: "ID of the worker, as returned by spawn_worker or list_workers.",
};

export const FOLLOW_UP_PROMPT_PROP: JsonSchemaProperty = {
  type: "string",
  minLength: 1,
  description: "Prompt to send to the worker.",
};

export const INTERRUPT_PROP: JsonSchemaProperty = {
  type: "boolean",
  default: false,
  description: "When true, cancel the active turn before sending the prompt.",
};
