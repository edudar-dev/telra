import type { PermissionOption } from "../types.ts";

const hasOptionId = (o: PermissionOption | null | undefined): o is PermissionOption =>
  Boolean(o && typeof o.optionId === "string" && o.optionId.length > 0);

const isNegativePermissionText = (o: PermissionOption): boolean =>
  /reject|deny|never/i.test(`${o.optionId} ${o.name ?? ""}`);

const isAlwaysPermissionText = (o: PermissionOption): boolean =>
  /always|forever|permanent/i.test(`${o.optionId} ${o.name ?? ""}`);

export function pickPermissionOption(
  options: PermissionOption[],
  decision: string,
): { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } } {
  const validOptions = Array.isArray(options) ? options.filter(hasOptionId) : [];
  const normalized = decision.trim().toLowerCase();

  if (normalized === "cancel" || normalized === "cancelled") {
    return { outcome: { outcome: "cancelled" } };
  }

  const exact = validOptions.find((o) => o.optionId === decision);
  if (exact) {
    return { outcome: { outcome: "selected", optionId: exact.optionId } };
  }

  if (normalized === "allow_always" || normalized === "always") {
    const opt =
      validOptions.find((o) => o.kind === "allow_always") ??
      validOptions.find(
        (o) =>
          !o.kind &&
          isAlwaysPermissionText(o) &&
          /allow|approve/i.test(`${o.optionId} ${o.name ?? ""}`) &&
          !isNegativePermissionText(o),
      );
    return opt
      ? { outcome: { outcome: "selected", optionId: opt.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }

  if (normalized === "allow" || normalized === "approve" || normalized === "yes") {
    const opt =
      validOptions.find((o) => o.kind === "allow_once") ??
      validOptions.find(
        (o) =>
          !o.kind &&
          /allow|approve/i.test(`${o.optionId} ${o.name ?? ""}`) &&
          !isAlwaysPermissionText(o) &&
          !isNegativePermissionText(o),
      );
    return opt
      ? { outcome: { outcome: "selected", optionId: opt.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }

  if (normalized === "deny" || normalized === "reject" || normalized === "no") {
    const rejectOpt =
      validOptions.find((o) => o.kind === "reject_once") ??
      validOptions.find(
        (o) =>
          !o.kind &&
          /reject|deny/i.test(`${o.optionId} ${o.name ?? ""}`) &&
          !isAlwaysPermissionText(o) &&
          !/never/i.test(`${o.optionId} ${o.name ?? ""}`),
      );
    return rejectOpt
      ? { outcome: { outcome: "selected", optionId: rejectOpt.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }

  return { outcome: { outcome: "cancelled" } };
}
