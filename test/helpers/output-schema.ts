import type { OutputSchema, OutputType } from "../../src/mcp/mcp-schema.ts";

function typeOf(value: unknown): OutputType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value as OutputType;
}

/**
 * Lists how `value`, as sent over the wire, departs from `schema`. Stricter than the
 * schema itself: an undeclared property counts, so that a changed shape is noticed.
 */
export function schemaViolations(schema: OutputSchema, value: unknown, path = "$"): string[] {
  const actual = typeOf(value);
  const allowed: readonly OutputType[] = [schema.type].flat();
  if (!allowed.includes(actual) && !(actual === "integer" && allowed.includes("number"))) {
    return [`${path}: expected ${allowed.join(" or ")}, got ${actual}`];
  }
  if (schema.enum && !schema.enum.includes(value as string)) {
    return [`${path}: ${JSON.stringify(value)} is not one of ${schema.enum.join(", ")}`];
  }
  if (actual === "array") {
    const { items } = schema;
    if (!items) return [];
    return (value as unknown[]).flatMap((item, i) =>
      schemaViolations(items, item, `${path}[${i}]`),
    );
  }
  if (actual !== "object") return [];

  const record = value as Record<string, unknown>;
  const missing = (required: readonly string[]) => required.filter((key) => !(key in record));
  const violations = missing(schema.required ?? []).map((key) => `${path}.${key}: missing`);
  if (schema.anyOf?.every((option) => missing(option.required).length > 0)) {
    violations.push(`${path}: matches no alternative of anyOf`);
  }
  for (const [key, item] of Object.entries(record)) {
    const property = schema.properties?.[key];
    if (property) violations.push(...schemaViolations(property, item, `${path}.${key}`));
    else violations.push(`${path}.${key}: undeclared`);
  }
  return violations;
}
