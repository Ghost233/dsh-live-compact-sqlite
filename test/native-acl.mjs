import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, parse, toNamespacedPath } from "node:path";
import { resetShadowAccessState, tightenShadow, writeShadowFile } from "../shadow.js";

assert.equal(process.platform, "win32");
const file = join(process.env.SPINE_SHADOW_DIR, "native-test.txt");
function checkAcl(target, inherited) {
  const path = toNamespacedPath(target);
  execFileSync("icacls.exe", [path, "/verify"], { stdio: "inherit" });
  const output = execFileSync("icacls.exe", [path], { encoding: "utf8" });
  assert.match(output, /\(F\)/);
  assert.equal(output.includes("(I)"), inherited);
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $path = $env:ACL_PROBE
    $volume = [IO.DriveInfo]::new($env:ACL_DRIVE)
    $section = [Security.AccessControl.AccessControlSections]::Access
    if ([IO.Directory]::Exists($path)) {
      $acl = [IO.Directory]::GetAccessControl($path, $section)
    } else {
      $acl = [IO.File]::GetAccessControl($path, $section)
    }
    $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $expected = [Collections.Generic.HashSet[string]]::new()
    foreach ($sid in @($user, 'S-1-5-18', 'S-1-5-32-544')) { [void]$expected.Add($sid) }
    $inherited = $env:ACL_INHERITED -eq 'true'
    if ($volume.DriveFormat -ne 'NTFS' -or
        $acl.AreAccessRulesProtected -eq $inherited -or $rules.Count -ne 3) { exit 1 }
    foreach ($r in $rules) {
      if ($r.IsInherited -ne $inherited -or $r.AccessControlType -ne 'Allow' -or
          $r.FileSystemRights -ne 'FullControl' -or !$expected.Remove($r.IdentityReference.Value)) { exit 1 }
    }
    if ($expected.Count -ne 0) { exit 1 }
  `], { env: { ...process.env, ACL_PROBE: path, ACL_DRIVE: parse(target).root, ACL_INHERITED: String(inherited) }, stdio: "inherit" });
}
// New files inherit from a verified directory. A fresh reader protects old
// files individually before trusting them, including explicit legacy ACEs.
writeShadowFile(file, "ACL probe");
checkAcl(process.env.SPINE_SHADOW_DIR, false);
checkAcl(file, true);
resetShadowAccessState();
tightenShadow(process.env.SPINE_SHADOW_DIR, "dir");
tightenShadow(file, "file");
checkAcl(file, false);

// Exercise a cold ACL check on both backends, even with a short CI temp root.
// Let Node remove the fixture: an outer test runner may still use MAX_PATH.
const deepRoot = mkdtempSync(join(process.env.SPINE_SHADOW_DIR, "long-"));
try {
  for (const engine of ["powershell", "icacls"]) {
    resetShadowAccessState();
    const access = { env: { ...process.env, SPINE_WINDOWS_ACL_ENGINE: engine } };
    const dir = join(deepRoot, "deep-".repeat(26), engine + "-".repeat(130));
    const marker = join(dir, "recovered.wxi-test");
    mkdirSync(dir, { recursive: true });
    writeFileSync(marker, "");
    tightenShadow(marker, "file", access);
    checkAcl(marker, false);
    tightenShadow(dir, "dir", access);
    checkAcl(dir, false);
  }
} finally {
  rmSync(deepRoot, { recursive: true, force: true });
}
console.log("NTFS verified protected and inherited ACLs, including long files and directories");
