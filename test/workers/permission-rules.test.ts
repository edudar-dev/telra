import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PermissionTarget } from "../../src/types.ts";
import {
  offersWorkerRule,
  permissionTarget,
  ruleCovers,
  ruleFor,
} from "../../src/workers/permission-rules.ts";

const CWD = "/repo";

function shell(commandLine: unknown, cwd: string = CWD): Record<string, unknown> {
  return { toolCall: { name: "run_command", rawInput: { CommandLine: commandLine, Cwd: cwd } } };
}

function command(line: string, cwd: string = CWD): PermissionTarget {
  return { kind: "command", command: line, cwd };
}

/** Whether approving `approved`, shortened to `edited`, also approves `next`. */
function covers(approved: string, next: string, edited?: string): boolean {
  const rule = ruleFor(command(approved), edited);
  assert.ok(rule, `no rule for ${approved}`);
  return ruleCovers(rule, command(next));
}

describe("what a permission request can be trusted by", () => {
  const eligible = [
    "npm test",
    "git log --format=%h -n 5",
    "npm test -- --grep 'a && b; $HOME'",
    'git commit -m "fix (part 1) | done"',
    "ls src/*.ts",
  ];
  for (const line of eligible) {
    it(`reads the command ${line}`, () => {
      assert.deepEqual(permissionTarget(shell(line)), command(line));
    });
  }

  const ineligible: Array<[string, unknown]> = [
    ["a pipe", "cat a | sh"],
    ["a chain", "npm test && rm -rf build"],
    ["a sequence", "npm test; rm -rf build"],
    ["a background command", "npm test & rm -rf build"],
    ["an output redirect", "echo x > ~/.zshrc"],
    ["an input redirect", "sh < script"],
    ["a subshell", "(cd /tmp)"],
    ["a command substitution", "echo $(id)"],
    ["backticks", "echo `id`"],
    ["a variable", "rm -rf $HOME"],
    ["a substitution in double quotes", 'echo "$(id)"'],
    ["backticks in double quotes", 'echo "`id`"'],
    ["an escape", "echo a\\;b"],
    ["a line break", "npm test\nrm -rf build"],
    ["a quoted line break", "echo 'a\nb'"],
    ["an open quote", "echo 'a"],
    ["a leading assignment", "PATH=/tmp npm test"],
    ["nothing", "   "],
    ["no command text", undefined],
    ["a very long command", `echo ${"x".repeat(5000)}`],
  ];
  for (const [label, line] of ineligible) {
    it(`offers nothing for ${label}`, () => {
      assert.equal(permissionTarget(shell(line)), undefined);
    });
  }

  it("offers nothing for a command that leaves the sandbox", () => {
    const rawInput = { CommandLine: "npm test", Cwd: CWD, BypassSandbox: true };
    const params = { toolCall: { name: "run_command", rawInput } };
    assert.equal(permissionTarget(params), undefined);
  });

  it("reads an MCP tool from the fields it is routed by", () => {
    const rawInput = { ServerName: "github", ToolName: "get_issue", Arguments: { id: 1 } };
    const params = { toolCall: { name: "call_mcp_tool", title: "Other", rawInput } };
    assert.deepEqual(permissionTarget(params), {
      kind: "tool",
      server: "github",
      tool: "get_issue",
    });
  });

  it("offers nothing for another kind of tool call, or a title alone", () => {
    const rawInput = { CommandLine: "npm test" };
    assert.equal(permissionTarget({ toolCall: { name: "edit_file", rawInput } }), undefined);
    assert.equal(permissionTarget({ toolCall: { title: "Run command: npm test" } }), undefined);
    assert.equal(permissionTarget({}), undefined);
  });

  it("offers a rule only without agy's own lasting approval", () => {
    const once = { optionId: "allow", kind: "allow_once" };
    const always = { optionId: "always", kind: "allow_always" };
    const deny = { optionId: "deny", kind: "reject_once" };
    assert.equal(offersWorkerRule([once, deny]), true);
    assert.equal(offersWorkerRule([once, always, deny]), false);
    assert.equal(offersWorkerRule([deny]), false);
  });
});

describe("what a rule approves", () => {
  it("approves only the identical command when it was left as it was", () => {
    assert.equal(covers("npm test", "npm test"), true);
    assert.equal(covers("npm test", "npm  test"), true);
    assert.equal(covers("npm test", "npm test --watch"), false);
    assert.equal(covers("npm test", "npm run build"), false);
    assert.equal(covers("npm test", "npm test", "npm test"), true);
  });

  it("approves commands starting with what the user shortened it to", () => {
    const approved = "npm test -- --grep 'sidebar cards'";
    assert.equal(covers(approved, "npm test", "npm test"), true);
    assert.equal(covers(approved, "npm test -- --watch", "npm test"), true);
    assert.equal(covers(approved, "npm testing", "npm test"), false);
    assert.equal(covers(approved, "npm run build", "npm test"), false);
  });

  // Shells disagree on where quotes end: cmd.exe, PowerShell and fish respectively.
  const chainedElsewhere = [
    "npm test 'a & del x'",
    "npm test 'x\u2019; Remove-Item y; \u2018z'",
    "npm test 'a\\''; rm x #'",
  ];
  for (const line of chainedElsewhere) {
    it(`does not let a shortened command approve ${line}`, () => {
      const rule = ruleFor(command("npm test --verbose"), "npm test");
      assert.ok(rule);
      assert.equal(ruleCovers(rule, command(line)), false);
    });
  }

  it("refuses to shorten a command to words holding such characters", () => {
    assert.equal(ruleFor(command("npm test 'a & b' --verbose"), "npm test 'a & b'"), undefined);
  });

  it("refuses an edit that is not the leading words of the command", () => {
    for (const edited of ["", "npm tes", "npm build", "test", "npm test --watch", "npm; ls"]) {
      assert.equal(ruleFor(command("npm test"), edited), undefined, edited);
    }
  });

  it("stays within the directory it was given in", () => {
    const rule = ruleFor(command("npm test"));
    assert.ok(rule);
    assert.equal(ruleCovers(rule, command("npm test", "/elsewhere")), false);
  });

  it("approves a tool by server and name together", () => {
    const target: PermissionTarget = { kind: "tool", server: "github", tool: "get_issue" };
    const rule = ruleFor(target);
    assert.ok(rule);
    assert.equal(ruleCovers(rule, target), true);
    assert.equal(ruleCovers(rule, { ...target, server: "other" }), false);
    assert.equal(ruleCovers(rule, { ...target, tool: "delete_issue" }), false);
    assert.equal(ruleCovers(rule, command("get_issue")), false);
  });
});
