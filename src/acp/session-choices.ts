import type { SessionChoice, SessionChoices } from "../types.ts";
import { agentProfile } from "./agent-profile.ts";

function choicesFrom(options: unknown[], group?: string): SessionChoice[] {
  const choices: SessionChoice[] = [];
  for (const option of options) {
    if (!option || typeof option !== "object") continue;
    const { value, name, group: groupId, options: nested } = option as Record<string, unknown>;
    if (typeof value === "string" && value) {
      choices.push({
        value,
        name: typeof name === "string" && name ? name : value,
        ...(group && { group }),
      });
    } else if (!group && typeof groupId === "string" && groupId && Array.isArray(nested)) {
      choices.push(...choicesFrom(nested, groupId));
    }
  }
  return choices;
}

/** ACP sends a complete catalog. Keep only selectable settings Telra can apply. */
export function readChoices(response: unknown): {
  choices?: SessionChoices;
  model?: string;
  thoughtLevel?: string;
} {
  if (
    !response ||
    typeof response !== "object" ||
    !("configOptions" in response) ||
    !Array.isArray(response.configOptions)
  )
    return {};
  const choices: SessionChoices = {};
  const current: { model?: string; thoughtLevel?: string } = {};
  for (const option of response.configOptions) {
    if (!option || typeof option !== "object" || option.type !== "select") continue;
    const profile = agentProfile();
    const key = profile.configOrder.find((key) => profile.configId(key) === option.id);
    if (!key || !Array.isArray(option.options)) continue;
    const values = choicesFrom(option.options);
    choices[key] =
      key === "mode"
        ? values.filter(({ value }) => Object.hasOwn(profile.modeRanks, value))
        : values;
    if (typeof option.currentValue !== "string") continue;
    if (key === "model") current.model = option.currentValue;
    if (key === "thought_level") current.thoughtLevel = option.currentValue;
  }
  return { choices, ...current };
}
