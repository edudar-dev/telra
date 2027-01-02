export type JsonSchemaPrimitiveType = "string" | "number" | "integer" | "boolean" | "array";

export interface JsonSchemaProperty {
  type: JsonSchemaPrimitiveType | readonly JsonSchemaPrimitiveType[];
  description?: string;
  default?: unknown;
  enum?: readonly (string | number | boolean)[];
  minLength?: number;
  minimum?: number;
  maximum?: number;
  items?: JsonSchemaProperty;
  minItems?: number;
}

export interface ToolInputSchema {
  type: "object";
  properties: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
  additionalProperties?: false;
}

export type OutputType = "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";

/** The part of JSON Schema that the published result shapes need. */
export interface OutputSchema {
  type: OutputType | readonly OutputType[];
  properties?: Record<string, OutputSchema>;
  required?: readonly string[];
  items?: OutputSchema;
  enum?: readonly string[];
  /** Alternative sets of further required properties, one of which a result carries. */
  anyOf?: readonly { required: readonly string[] }[];
}

/** MCP requires the root of an outputSchema to be an object. */
export type ToolOutputSchema = OutputSchema & { type: "object" };

/** MCP hints about what calling a tool does. All are stated, since the defaults assume the worst. */
export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolDefinition {
  name: string;
  /** MCP selects the icon matching the host theme. */
  icons?: readonly {
    theme: "light" | "dark";
    src: string;
    mimeType: string;
    sizes: readonly string[];
  }[];
  title?: string;
  description: string;
  inputSchema: ToolInputSchema;
  annotations?: ToolAnnotations;
  outputSchema?: ToolOutputSchema;
  _meta?: Record<string, unknown>;
}

export type ValidationResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; message: string; details: { argument: string; reason: string } };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  return typeof value;
}

function formatExpectedTypes(type: JsonSchemaProperty["type"]): string {
  const types = Array.isArray(type) ? type : [type];
  if (types.length === 1) return types[0] ?? "valid value";
  if (types.length === 2) return `${types[0]} or ${types[1]}`;
  return `${types.slice(0, -1).join(", ")}, or ${types[types.length - 1]}`;
}

function matchesType(value: unknown, expected: JsonSchemaPrimitiveType): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
  }
}

function formatExpectedConstraint(prop: JsonSchemaProperty): string {
  if (prop.enum && prop.enum.length > 0) {
    return `one of: ${prop.enum.join(", ")}`;
  }
  const base = formatExpectedTypes(prop.type);
  const parts: string[] = [base];
  if (prop.minLength !== undefined && prop.minLength === 1 && base === "string") {
    return "non-empty string";
  }
  if (prop.minLength !== undefined && base === "string") {
    parts.push(`length >= ${prop.minLength}`);
  }
  if (prop.minimum !== undefined) {
    parts.push(`>= ${prop.minimum}`);
  }
  if (prop.maximum !== undefined) {
    parts.push(`<= ${prop.maximum}`);
  }
  if (prop.minItems !== undefined) {
    parts.push(`with at least ${prop.minItems} item(s)`);
  }
  return parts.join(" ");
}

function fail(argument: string, message: string, reason: string): ValidationResult {
  return {
    ok: false,
    message,
    details: { argument, reason },
  };
}

function validateValue(
  name: string,
  value: unknown,
  prop: JsonSchemaProperty,
): ValidationResult | null {
  const allowedTypes = Array.isArray(prop.type) ? prop.type : [prop.type];
  if (!allowedTypes.some((t) => matchesType(value, t))) {
    const expected = formatExpectedTypes(prop.type);
    return fail(
      name,
      `Invalid argument "${name}": expected ${expected}, got ${describeType(value)}`,
      "invalid_type",
    );
  }

  if (prop.enum && !prop.enum.includes(value as string | number | boolean)) {
    const allowed = prop.enum.join(", ");
    return fail(
      name,
      `Invalid argument "${name}": expected one of ${allowed}, got ${JSON.stringify(value)}`,
      "invalid_enum",
    );
  }

  if (typeof value === "string" && prop.minLength !== undefined && value.length < prop.minLength) {
    const expected =
      prop.minLength === 1 ? "a non-empty string" : `a string with length >= ${prop.minLength}`;
    return fail(
      name,
      `Invalid argument "${name}": expected ${expected}, got ${JSON.stringify(value)}`,
      "min_length",
    );
  }

  if (typeof value === "number") {
    if (prop.minimum !== undefined && value < prop.minimum) {
      return fail(
        name,
        `Invalid argument "${name}": expected ${formatExpectedTypes(prop.type)} >= ${prop.minimum}, got ${value}`,
        "minimum",
      );
    }
    if (prop.maximum !== undefined && value > prop.maximum) {
      return fail(
        name,
        `Invalid argument "${name}": expected ${formatExpectedTypes(prop.type)} <= ${prop.maximum}, got ${value}`,
        "maximum",
      );
    }
  }

  if (Array.isArray(value)) {
    if (prop.minItems !== undefined && value.length < prop.minItems) {
      return fail(
        name,
        `Invalid argument "${name}": expected array with at least ${prop.minItems} item(s), got ${value.length}`,
        "min_items",
      );
    }
    if (prop.items) {
      for (let i = 0; i < value.length; i += 1) {
        const itemErr = validateValue(`${name}[${i}]`, value[i], prop.items);
        if (itemErr) return itemErr;
      }
    }
  }

  return null;
}

/**
 * Validate tool call arguments directly against a tool's published inputSchema
 * so published schemas and runtime validation cannot drift apart.
 */
export function validateToolArguments(schema: ToolInputSchema, rawArgs: unknown): ValidationResult {
  if (rawArgs === undefined) {
    rawArgs = {};
  }
  if (!isPlainObject(rawArgs)) {
    return fail(
      "arguments",
      `Invalid "arguments": expected object, got ${describeType(rawArgs)}`,
      "invalid_type",
    );
  }

  const properties = schema.properties;

  if (schema.additionalProperties === false) {
    const allowedKeys = Object.keys(properties);
    for (const key of Object.keys(rawArgs)) {
      if (!Object.hasOwn(properties, key)) {
        const suffix =
          allowedKeys.length > 0
            ? ` (allowed: ${allowedKeys.join(", ")})`
            : " (no arguments expected)";
        return fail(key, `Unknown argument "${key}"${suffix}`, "unknown_argument");
      }
    }
  }

  if (schema.required) {
    for (const key of schema.required) {
      if (!Object.hasOwn(rawArgs, key) || rawArgs[key] === undefined) {
        const prop = Object.hasOwn(properties, key) ? properties[key] : undefined;
        const expected = prop ? ` (expected ${formatExpectedConstraint(prop)})` : "";
        return fail(key, `Missing required argument "${key}"${expected}`, "missing_required");
      }
    }
  }

  const validated: Record<string, unknown> = {};
  for (const key of Object.keys(rawArgs)) {
    const value = rawArgs[key];
    if (value === undefined) continue;
    const prop = Object.hasOwn(properties, key) ? properties[key] : undefined;
    if (!prop) {
      if (key === "__proto__") {
        Object.defineProperty(validated, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        validated[key] = value;
      }
      continue;
    }
    const err = validateValue(key, value, prop);
    if (err) return err;
    validated[key] = value;
  }

  return { ok: true, args: validated };
}

export function indexToolsByName<T extends ToolDefinition>(tools: readonly T[]): Map<string, T> {
  return new Map(tools.map((tool) => [tool.name, tool]));
}
