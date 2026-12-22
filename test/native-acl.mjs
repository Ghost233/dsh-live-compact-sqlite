import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { resetShadowAccessState, tightenShadow, writeShadowFile } from "../shadow.js";

assert.equal(process.platform, "win32");
const file = join(process.env.SPINE_SHADOW_DIR, "native-test.txt");
function checkAcl(path, inherited) {
  execFileSync("icacls.exe", [path, "/verify"], { stdio: "inherit" });
  const output = execFileSync("icacls.exe", [path], { encoding: "utf8" });
  assert.match(output, /\(F\)/);
  assert.equal(output.includes("(I)"), inherited);
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $path = $env:ACL_PROBE
    $volume = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($path))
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
  `], { env: { ...process.env, ACL_PROBE: path, ACL_INHERITED: String(inherited) }, stdio: "inherit" });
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
console.log("NTFS icacls verified parent, inherited file and protected file");
