// Node reports no file owner on Windows and cannot edit ACLs, so both go through .NET in
// Windows PowerShell. Its module cmdlets are avoided: a PSModulePath inherited from
// PowerShell 7 breaks them.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ACL_TIMEOUT_MS = 10_000;
const FOREIGN_OWNER = "foreign-owner";
const TRUSTED = "trusted";

// Every check starts PowerShell, which neither daemon startup nor the hook can afford
// twice. Keyed by identity, so that a directory made anew is checked again.
const securedDirs = new Set<string>();
const ownedPaths = new Set<string>();

function identityOf(target: string): string {
  const { dev, ino, birthtimeNs } = fs.statSync(target, { bigint: true });
  return `${path.resolve(target)}|${dev}|${ino}|${birthtimeNs}`;
}

// SYSTEM and Administrators can reach any directory anyway, and an elevated process
// creates directories that Administrators own.
const PREPARE = [
  "$ErrorActionPreference = 'Stop'",
  "$sidType = [System.Security.Principal.SecurityIdentifier]",
  "$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User",
  "$trusted = @($user, $sidType::new('S-1-5-18'), $sidType::new('S-1-5-32-544'))",
];
const CHECK_OWNER = [
  "$entry = if ([System.IO.Directory]::Exists($path)) { [System.IO.DirectoryInfo]::new($path) } else { [System.IO.FileInfo]::new($path) }",
  "$owner = $entry.GetAccessControl('Owner').GetOwner($sidType)",
  `if ($trusted -notcontains $owner) { [Console]::Out.Write('${FOREIGN_OWNER}' + $path); exit }`,
];
// Writes a whole new access list, so that no entry someone added earlier survives.
const REPLACE_ACCESS = [
  "$acl = [System.Security.AccessControl.DirectorySecurity]::new()",
  "$acl.SetAccessRuleProtection($true, $false)",
  "foreach ($sid in $trusted) { $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')) }",
  "$entry.SetAccessControl($acl)",
];

function runOnPaths(paths: string[], commands: string[], timeoutMs: number): void {
  const powershell = path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32/WindowsPowerShell/v1.0/powershell.exe",
  );
  const script = [
    ...PREPARE,
    `foreach ($path in $env:TELRA_CHECKED_PATHS.Split('|')) { ${commands.join("; ")} }`,
    `[Console]::Out.Write('${TRUSTED}')`,
  ].join("; ");
  const unverified = `Refusing to use ${paths.join(", ")}: cannot verify who has access`;
  let answer: string;
  try {
    answer = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      // No Windows path can contain the separator.
      env: { ...process.env, TELRA_CHECKED_PATHS: paths.map((p) => path.resolve(p)).join("|") },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: timeoutMs,
    }).trim();
  } catch (cause) {
    throw new Error(unverified, { cause });
  }
  if (answer.startsWith(FOREIGN_OWNER)) {
    const foreign = answer.slice(FOREIGN_OWNER.length);
    throw new Error(`Refusing to use ${foreign}: it is owned by another user`);
  }
  if (answer !== TRUSTED) throw new Error(unverified);
}

/** Whether only this user (and administrators) can create or replace `target`. */
function isInUserProfile(target: string): boolean {
  const relative = path.relative(fs.realpathSync.native(os.homedir()), target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * The owner of a link cannot be read without following it, so a link is only accepted
 * where nobody else could have made it.
 */
function assertNotForeignLink(dir: string): void {
  if (!fs.lstatSync(dir).isSymbolicLink()) return;
  const parent = fs.realpathSync.native(path.dirname(path.resolve(dir)));
  if (!isInUserProfile(path.join(parent, path.basename(dir)))) {
    throw new Error(`Refusing to use ${dir}: it is a link outside your user profile`);
  }
}

function fileIdentityOf(file: string): string | undefined {
  try {
    return fs.lstatSync(file).isFile() ? identityOf(file) : undefined;
  } catch {
    return undefined;
  }
}

function checkOwners(targets: string[], timeoutMs: number): void {
  const unchecked = targets
    .map((target) => ({ target, identity: identityOf(target) }))
    .filter(({ identity }) => !securedDirs.has(identity) && !ownedPaths.has(identity));
  if (unchecked.length === 0) return;
  runOnPaths(
    unchecked.map(({ target }) => target),
    CHECK_OWNER,
    timeoutMs,
  );
  for (const { identity } of unchecked) ownedPaths.add(identity);
}

/**
 * Throws if another user could have made the existing directory `dir`, or `file` inside
 * it. A directory inside the user profile is accepted without starting PowerShell.
 */
export function assertWindowsOwner(dir: string, timeoutMs = ACL_TIMEOUT_MS, file?: string): void {
  assertNotForeignLink(dir);
  if (!fs.existsSync(dir)) return;
  if (isInUserProfile(fs.realpathSync.native(dir))) return;
  const before = file === undefined ? undefined : fileIdentityOf(file);
  if (file === undefined || before === undefined) {
    checkOwners([dir], timeoutMs);
    return;
  }
  try {
    checkOwners([dir, file], timeoutMs);
  } catch (err) {
    const after = fileIdentityOf(file);
    if (after === before) throw err;
    // A daemon removed or replaced the file during the check, so check what is there now.
    checkOwners(after === undefined ? [dir] : [dir, file], timeoutMs);
  }
}

/**
 * Leaves each directory accessible to the current user, SYSTEM and Administrators only.
 * Throws if another user owns one or its access list cannot be replaced.
 */
export function makeWindowsDirsPrivate(dirs: string[]): void {
  for (const dir of dirs) assertNotForeignLink(dir);
  const pending = dirs.filter((dir) => !securedDirs.has(identityOf(dir)));
  if (pending.length === 0) return;
  runOnPaths(pending, [...CHECK_OWNER, ...REPLACE_ACCESS], ACL_TIMEOUT_MS);
  for (const dir of pending) securedDirs.add(identityOf(dir));
}
