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

// SYSTEM and Administrators can reach any directory anyway, and an elevated process
// creates directories that Administrators own.
const CHECK_OWNER = [
  "$ErrorActionPreference = 'Stop'",
  "$sidType = [System.Security.Principal.SecurityIdentifier]",
  "$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User",
  "$trusted = @($user, $sidType::new('S-1-5-18'), $sidType::new('S-1-5-32-544'))",
  "$dir = [System.IO.DirectoryInfo]::new($env:TELRA_PRIVATE_DIR)",
  "$owner = $dir.GetAccessControl('Owner').GetOwner($sidType)",
  `if ($trusted -notcontains $owner) { [Console]::Out.Write('${FOREIGN_OWNER}'); exit }`,
];

// Writes a whole new access list, so that no entry someone added earlier survives.
const REPLACE_ACCESS = [
  "$acl = [System.Security.AccessControl.DirectorySecurity]::new()",
  "$acl.SetAccessRuleProtection($true, $false)",
  "foreach ($sid in $trusted) { $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')) }",
  "$dir.SetAccessControl($acl)",
];

function runOnDirectory(dir: string, commands: string[]): void {
  const powershell = path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32/WindowsPowerShell/v1.0/powershell.exe",
  );
  const script = [...commands, `[Console]::Out.Write('${TRUSTED}')`].join("; ");
  let answer: string;
  try {
    answer = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      env: { ...process.env, TELRA_PRIVATE_DIR: path.resolve(dir) },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: ACL_TIMEOUT_MS,
    }).trim();
  } catch (cause) {
    throw new Error(`Refusing to use ${dir}: cannot verify who has access to it`, { cause });
  }
  if (answer === FOREIGN_OWNER) {
    throw new Error(`Refusing to use ${dir}: it is owned by another user`);
  }
  if (answer !== TRUSTED) {
    throw new Error(`Refusing to use ${dir}: cannot verify who has access to it`);
  }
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

/**
 * Throws if another user could have made the existing directory `dir`. One inside the
 * user profile is accepted without starting PowerShell, which would cost the hook much
 * of its time limit.
 */
export function assertWindowsDirOwner(dir: string): void {
  assertNotForeignLink(dir);
  if (!fs.existsSync(dir)) return;
  if (isInUserProfile(fs.realpathSync.native(dir))) return;
  runOnDirectory(dir, CHECK_OWNER);
}

/**
 * Leaves `dir` accessible to the current user, SYSTEM and Administrators only. Throws if
 * another user owns it or its access list cannot be replaced.
 */
export function makeWindowsDirPrivate(dir: string): void {
  assertNotForeignLink(dir);
  runOnDirectory(dir, [...CHECK_OWNER, ...REPLACE_ACCESS]);
}
