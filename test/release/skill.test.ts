import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { APP_ONLY_META, TOOLS } from "../../src/mcp/mcp-tools.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");
/** Longest skill description Antigravity and other skill hosts accept. */
const MAX_DESCRIPTION_CHARS = 1024;

describe("telra skill", () => {
  const skill = () => read("skills/telra/SKILL.md").replace(/\r\n/g, "\n");

  it("has frontmatter naming the skill and saying when to use it", () => {
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skill())?.[1];
    assert.ok(frontmatter, "missing frontmatter");
    assert.match(frontmatter, /^name: telra$/m);
    const description = /^description: >-\n((?: {2}.*\n?)+)/m.exec(frontmatter)?.[1] ?? "";
    assert.match(description, /\/telra/);
    assert.ok(description.length <= MAX_DESCRIPTION_CHARS, "description too long");
  });

  it("uses every worker tool the main agent is offered", () => {
    const offered = TOOLS.filter((tool) => tool._meta !== APP_ONLY_META).map((tool) => tool.name);
    for (const name of offered) assert.match(skill(), new RegExp(`\`${name}\``));
  });

  it("only passes telra-ctl options that exist", () => {
    const cli = read("src/worker-ctl.ts");
    const cited = new Set(skill().match(/(?<![\w-])--[a-z][a-z-]*/g));
    assert.ok(cited.has("--until-message"));
    for (const option of cited) assert.ok(cli.includes(`"${option}"`), `unknown ${option}`);
  });
});
