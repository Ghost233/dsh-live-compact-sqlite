import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, parse, toNamespacedPath } from "node:path";
import { revisionText } from "../penro-revisions.js";
import { archiveIngress, loadBoundIngress } from "../penro-vault.js";
import { contentHash } from "../raw.js";
import { resetShadowAccessState, tightenShadow, win32Tool, writeShadowFile } from "../shadow.js";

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

// Observe real SDDL readbacks on both cold worker routes. No timing threshold.
const root = process.env.SPINE_SHADOW_DIR, engine = process.env.SPINE_WINDOWS_ACL_ENGINE;
const cold = mkdtempSync(join(root, "cold-"));
const run = execFileSync;
try {
  process.env.SPINE_SHADOW_DIR = cold;
  delete process.env.SPINE_WINDOWS_ACL_ENGINE;
  const id = "session", body = "[1,2,3,4,5,6,7,8]", preview = contentHash("preview");
  const proof = { target: "ingress:old", from: 1, seq: 2, previewSha256: preview };
  const pair = archiveIngress({ id }, {
    target: proof.target, body, extra: { resultFrom: 1, previewSha256: preview },
  }, () => ({}));
  const targets = [cold, dirname(pair.meta), pair.meta, pair.file];
  const expected = new Set(targets.map(path => realpathSync.native(path)));
  const saved = [];
  let writes = 0;
  childProcess.execFileSync = (exe, args, options) => {
    if (exe === win32Tool("WindowsPowerShell\\v1.0\\powershell.exe")) writes++;
    if (exe === win32Tool("icacls.exe")) {
      if (args.includes("/save")) saved.push(realpathSync.native(args[0]));
      if (args.includes("/grant:r") || args.includes("/restore")) writes++;
    }
    return run(exe, args, options);
  };
  syncBuiltinESMExports();
  resetShadowAccessState();
  assert.equal(loadBoundIngress(id, proof, 1024).text, body);
  assert.deepEqual(new Set(saved), expected);
  resetShadowAccessState();
  saved.length = writes = 0;
  const request = { base: { callId: "old" }, observation: true, start: 0, seq: 2, preview };
  assert.equal(revisionText(id, request, body.replace("3", "23")).count, 1);
  assert.deepEqual(new Set(saved), expected);
  assert.equal(saved.length, 4);
  assert.equal(writes, 0, "protected paths need no further grants");
  checkAcl(pair.meta, false);
  checkAcl(pair.file, false);
} finally {
  childProcess.execFileSync = run;
  syncBuiltinESMExports();
  process.env.SPINE_SHADOW_DIR = root;
  if (engine === undefined) delete process.env.SPINE_WINDOWS_ACL_ENGINE;
  else process.env.SPINE_WINDOWS_ACL_ENGINE = engine;
  rmSync(cold, { recursive: true, force: true });
}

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
