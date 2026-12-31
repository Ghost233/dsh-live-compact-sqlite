import assert from "node:assert/strict";
import fs, {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Spine from "../index.js";
import { captureOwnedToolResult, contentHash, rawName, readRawToolResult } from "../raw.js";
import {
  directoryIdentity, ensureShadowDir, isWindowsAmsiCrash, resetShadowAccessState, sessionDir, shadowAccessFused, shadowAccessPlan,
  tightenShadow, verifyWindowsSddlDacl, win32Tool, writeShadowFile,
} from "../shadow.js";
import { windowsAclCall } from "./helpers/windows-acl.mjs";
import { withRecoveryClock } from "./helpers/recovery-clock.mjs";

const SID = "S-1-5-21-100-200-300-1001";
const ENV = { SystemRoot: "D:\\WinX", Path: "untrusted-path" };

function fixture(t, env = ENV) {
  resetShadowAccessState();
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "spine-acl-")));
  const dir = join(base, "shadow");
  mkdirSync(dir);
  const calls = [];
  const actions = [];
  const access = {
    platform: "win32", env,
    execFile(file, args, options) {
      calls.push({ file, args, options });
      if (file === win32Tool("whoami.exe", env)) return `"DOMAIN\\user","${SID}"\r\n`;
      actions.push(windowsAclCall(file, args, options, env, SID));
      return "DSH_SHADOW_ACL_OK";
    },
  };
  t.after(() => { resetShadowAccessState(); rmSync(base, { recursive: true, force: true }); });
  return { base, dir, calls, actions, access };
}

test("replacement script drops all prior explicit ACEs and checks the whole protected allowlist", (t) => {
  const f = fixture(t);
  ensureShadowDir(f.dir, f.access);
  const { script } = f.actions[0];
  // Structural audit, not a PowerShell interpreter or a native Windows PASS.
  assert.match(script, /\$sids = @\(\$sidText, 'S-1-5-18', 'S-1-5-32-544'\)/);
  assert.match(script, /AccessControlSections\]::Access/g);
  assert.match(script, /\$rules.Count -ne \$expected.Count/);
  assert.match(script, /!\$expected.Remove\(\$rule.IdentityReference.Value\) -or \$rule.IsInherited/);
  for (const field of ["AccessControlType", "FileSystemRights", "InheritanceFlags", "PropagationFlags"]) {
    assert.match(script, new RegExp(`\\$rule\\.${field} -ne`));
  }
  assert.match(script, /FileAttributes\]::ReparsePoint/);
  assert.doesNotMatch(script, /AccessControlSections\]::(?:All|Audit|Owner|Group)/);
  assert.doesNotMatch(script, /\$acl\s*=.*GetAccessControl/);
  assert.match(script, /catch\s*\{[^}]*exit 1/);
  assert.equal(JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).files.includes("shadow.js"), true);
});

test("Windows shadow creation succeeds when the launcher refuses encoded commands", (t) => {
  const f = fixture(t);
  const execute = f.access.execFile;
  f.access.execFile = (file, args, options) => {
    if (args.includes("-EncodedCommand")) {
      const error = new Error("spawn EPERM");
      error.code = "EPERM";
      throw error;
    }
    return execute(file, args, options);
  };
  ensureShadowDir(f.dir, f.access);
  assert.equal(f.actions.length, 1);
  assert.equal(f.actions[0].kind, "dir");
  assert.equal(shadowAccessFused(), false);
});

test("paths travel as environment data with one fixed PowerShell program", (t) => {
  const env = { ...ENV, dsh_shadow_acl_path: "stale", DsH_ShAdOw_AcL_sId: "stale" };
  const f = fixture(t, env);
  ensureShadowDir(f.dir, f.access);
  const file = join(f.dir, "quote' ; $(Get-Date) ` Unicode-中.txt");
  writeFileSync(file, "old");
  tightenShadow(file, "file", f.access);
  assert.equal(f.actions[1].path, file);
  assert.equal(f.actions[1].script, f.actions[0].script);
  assert.equal(f.calls[1].args[4], f.calls[2].args[4]);
  assert.equal(f.calls[2].args.some((value) => value.includes(file)), false);
  assert.equal(Object.keys(f.calls[2].options.env).filter((key) => /^dsh_shadow_acl_path$/i.test(key)).length, 1);
  assert.equal(Object.keys(f.calls[2].options.env).filter((key) => /^dsh_shadow_acl_sid$/i.test(key)).length, 1);
});

test("legacy raw and meta files each require replacement even under a confirmed parent; no sweep", (t) => {
  const f = fixture(t);
  ensureShadowDir(f.dir, f.access);
  const toolCallId = "legacy";
  const file = join(f.dir, rawName(toolCallId));
  const text = "synthetic legacy backup";
  writeFileSync(file, text);
  writeFileSync(`${file}.meta.json`, JSON.stringify({ toolCallId, bytes: Buffer.byteLength(text), sha256: contentHash(text) }));
  const unrelated = join(f.dir, "unrelated.txt");
  writeFileSync(unrelated, "leave alone");
  const result = readRawToolResult({ dir: f.dir, toolCallId, access: f.access });
  assert.equal(result.ok, true);
  assert.deepEqual(f.actions.map(({ path, kind }) => [path, kind]), [[f.dir, "dir"], [file, "file"], [`${file}.meta.json`, "file"]]);
  assert.equal(readRawToolResult({ dir: f.dir, toolCallId, access: f.access }).ok, true);
  assert.equal(f.actions.length, 3);
  assert.equal(readFileSync(unrelated, "utf8"), "leave alone");
});

test("read-only recovery can skip repeated ACL tightening while retaining raw/meta verification", (t) => {
  const f = fixture(t);
  ensureShadowDir(f.dir, f.access);
  f.actions.length = 0;
  const toolCallId = "recovery";
  const file = join(f.dir, rawName(toolCallId));
  const text = "synthetic recovery backup";
  writeFileSync(file, text);
  writeFileSync(`${file}.meta.json`, JSON.stringify({ toolCallId, bytes: Buffer.byteLength(text), sha256: contentHash(text) }));
  const result = readRawToolResult({ dir: f.dir, toolCallId, access: f.access, tighten: false });
  assert.equal(result.ok, true);
  assert.equal(f.actions.length, 0, "read-only recovery must not spawn per-file ACL work");
  assert.equal(result.sha256, contentHash(text));
});

test("prune revalidation stays read-only after recovery", (t) => {
  const f = fixture(t);
  const previous = process.env.SPINE_SHADOW_DIR;
  process.env.SPINE_SHADOW_DIR = f.dir;
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = previous;
  });
  const session = { id: "prune-revalidation" };
  const dir = sessionDir(f.dir, session.id);
  mkdirSync(dir);
  const toolCallId = "prune-revalidation-tool";
  const file = join(dir, rawName(toolCallId));
  const text = "cached raw for prune revalidation";
  writeFileSync(file, text);
  writeFileSync(`${file}.meta.json`, JSON.stringify({ toolCallId, bytes: Buffer.byteLength(text), sha256: contentHash(text) }));
  const engine = Object.create(Spine.prototype);
  engine.rawSeen = new Map([[`${session.id}\0${toolCallId}`, { ok: true, path: file, bytes: Buffer.byteLength(text), sha256: contentHash(text), toolCallId, aclVerified: true }]]);
  engine.surfaceToolIds = () => [toolCallId];
  f.actions.length = 0;
  assert.deepEqual([...engine.rawVerifiedSet(session)], [toolCallId]);
  assert.equal(f.actions.length, 0, "prune revalidation must not spawn per-file ACL work");
});

test("large recovered surfaces refuse prune before per-file ACL work", (t) => {
  const f = fixture(t);
  const session = { id: "large-recovery" };
  const ids = Array.from({ length: 33 }, (_, index) => `recovered-${index}`);
  const engine = Object.create(Spine.prototype);
  engine.rawSeen = new Map(ids.map((id) => [`${session.id}\0${id}`, { ok: true, recovered: true, aclVerified: false, toolCallId: id }]));
  engine.surfaceToolIds = () => ids;
  assert.deepEqual([...engine.rawVerifiedSet(session)], []);
  assert.equal(f.actions.length, 0, "large recovery must fail closed without per-file ACL work");
});

test("recovery entry secures the existing session directory once, not each raw file", async (t) => {
  const f = fixture(t);
  const previous = process.env.SPINE_SHADOW_DIR;
  process.env.SPINE_SHADOW_DIR = f.dir;
  t.after(() => {
    if (previous === undefined) delete process.env.SPINE_SHADOW_DIR;
    else process.env.SPINE_SHADOW_DIR = previous;
  });
  const session = { id: "recovery-session" };
  const dir = sessionDir(f.dir, session.id);
  mkdirSync(dir);
  const toolCallId = "recovery-entry";
  const file = join(dir, rawName(toolCallId));
  const text = "existing recovery payload";
  writeFileSync(file, text);
  writeFileSync(`${file}.meta.json`, JSON.stringify({ toolCallId, bytes: Buffer.byteLength(text), sha256: contentHash(text) }));
  const engine = Object.create(Spine.prototype);
  engine.rawSeen = new Map();
  engine.surfaceToolIds = () => [toolCallId];
  // Concurrent suites create siblings in the shared temp directory. Keep
  // the session and shadow root checks real, isolating only ancestor clocks.
  await withRecoveryClock(t, dir, toolCallId, 0, () => engine.recoverVisibleRaw(session, f.access));
  const recovered = engine.rawSeen.get(`${session.id}\0${toolCallId}`);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.sha256, contentHash(text));
  assert.deepEqual(f.actions.map(({ kind }) => kind), ["dir"], "recovery should recheck only the session directory ACL");
});

test("fresh exclusive and replacement writes use inherited allowlist without file children or traversal", (t) => {
  const f = fixture(t);
  ensureShadowDir(f.dir, f.access);
  const spy = t.mock.method(fs, "readdirSync", () => assert.fail("backup traversal"));
  syncBuiltinESMExports();
  try {
    const file = join(f.dir, "cut-1-12345678.txt");
    writeShadowFile(file, "first", f.access, { exclusive: true });
    tightenShadow(file, "file", f.access);
    writeShadowFile(file, "replacement", f.access);
    tightenShadow(file, "file", f.access);
    assert.equal(readFileSync(file, "utf8"), "replacement");
    assert.equal(f.calls.length, 2); // one whoami, one directory replacement
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a replaced cached file requires its own replacement again", (t) => {
  const f = fixture(t);
  const file = join(f.dir, "raw-1234567812345678.txt");
  writeShadowFile(file, "fresh", f.access, { exclusive: true });
  renameSync(file, join(f.dir, "old.txt")); // Keep old inode allocated.
  writeFileSync(file, "legacy replacement with possible explicit ACEs");
  tightenShadow(file, "file", f.access);
  assert.deepEqual(f.actions.map(({ kind }) => kind), ["dir", "file"]);
});

test("process reset rechecks SID, directory and requested legacy file", (t) => {
  const f = fixture(t);
  const file = join(f.dir, "raw-1234567812345678.txt");
  writeShadowFile(file, "fresh", f.access, { exclusive: true });
  resetShadowAccessState();
  ensureShadowDir(f.dir, f.access);
  tightenShadow(file, "file", f.access);
  assert.equal(f.calls.filter(({ file }) => file === win32Tool("whoami.exe", ENV)).length, 2);
  assert.deepEqual(f.actions.map(({ kind }) => kind), ["dir", "dir", "file"]);
});

for (const sid of ["", "S-2-5-21-1", "S-1-5", "S-1-05-21", "S-1-5-4294967296", "S-1-281474976710656-1", `S-1-5${"-1".repeat(16)}`, `${SID};exit 0`, `${SID}\n`]) {
  test(`invalid SID ${JSON.stringify(sid)} refuses before ACL child and fuses`, (t) => {
    const f = fixture(t);
    assert.throws(() => shadowAccessPlan("win32", sid));
    f.access.execFile = (file) => {
      assert.equal(file, win32Tool("whoami.exe", ENV));
      return `"DOMAIN\\user","${sid}"`;
    };
    assert.throws(() => ensureShadowDir(f.dir, f.access), (error) => error.code === "ESHADOWACCESS" && error.step === "whoami");
    assert.equal(shadowAccessFused(), true);
  });
}

for (const result of ["", "unexpected output", new Error("readback failed"), Object.assign(new Error("timeout"), { code: "ETIMEDOUT", signal: "SIGTERM" })]) {
  test(`missing readback confirmation or child failure fuses all cached paths: ${String(result)}`, (t) => {
    const f = fixture(t);
    ensureShadowDir(f.dir, f.access);
    const file = join(f.dir, "legacy.txt");
    writeFileSync(file, "old");
    let failures = 0;
    f.access.execFile = () => { failures++; if (result instanceof Error) throw result; return result; };
    assert.throws(() => tightenShadow(file, "file", f.access), (error) => error.code === "ESHADOWACCESS");
    assert.equal(shadowAccessFused(), true);
    assert.throws(() => writeShadowFile(join(f.dir, "new.txt"), "secret", f.access), (error) => error.code === "ESHADOWACCESS");
    assert.equal(existsSync(join(f.dir, "new.txt")), false);
    assert.equal(failures, 1);
  });
}

test("cached directory replacement is refused before a child or secret write", (t) => {
  const f = fixture(t);
  ensureShadowDir(f.dir, f.access);
  renameSync(f.dir, join(f.base, "old"));
  mkdirSync(f.dir);
  assert.throws(() => writeShadowFile(join(f.dir, "cut-1-12345678.txt"), "secret", f.access), (error) => error.code === "ESHADOWACCESS");
  assert.equal(f.calls.length, 2);
  assert.equal(shadowAccessFused(), true);
  assert.equal(existsSync(join(f.dir, "cut-1-12345678.txt")), false);
});

test("stable directory aliases share trust; retargeted aliases fail closed", (t) => {
  const f = fixture(t);
  ensureShadowDir(f.dir, f.access);
  const alias = join(f.base, "alias");
  symlinkSync(f.dir, alias, process.platform === "win32" ? "junction" : "dir");
  ensureShadowDir(alias, f.access);
  writeShadowFile(join(alias, "cut-1-12345678.txt"), "synthetic", f.access, { exclusive: true });
  assert.equal(f.calls.length, 2);
  unlinkSync(alias);
  const other = join(f.base, "other");
  mkdirSync(other);
  symlinkSync(other, alias, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => ensureShadowDir(alias, f.access), (error) => error.code === "ESHADOWACCESS");
  assert.equal(f.calls.length, 2);
});

test("a retargeted parent alias cannot redirect a legacy file correction", (t) => {
  const f = fixture(t);
  const alias = join(f.base, "alias");
  symlinkSync(f.dir, alias, process.platform === "win32" ? "junction" : "dir");
  ensureShadowDir(alias, f.access);
  unlinkSync(alias);
  const other = join(f.base, "other");
  mkdirSync(other);
  const file = join(other, "legacy.txt");
  writeFileSync(file, "outside requested shadow");
  symlinkSync(other, alias, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => tightenShadow(join(alias, "legacy.txt"), "file", f.access), (error) => error.code === "ESHADOWACCESS");
  assert.equal(f.calls.length, 2);
  assert.equal(readFileSync(file, "utf8"), "outside requested shadow");
});

for (const type of ["symlink", "hardlink"]) {
  test(`${type} file cannot redirect an ACL correction outside the shadow`, { skip: type === "symlink" && process.platform === "win32" }, (t) => {
    const f = fixture(t);
    ensureShadowDir(f.dir, f.access);
    const outside = join(f.base, "outside.txt");
    writeFileSync(outside, "outside");
    const file = join(f.dir, "legacy.txt");
    if (type === "symlink") symlinkSync(outside, file);
    else linkSync(outside, file);
    assert.throws(() => tightenShadow(file, "file", f.access), (error) => error.code === "ESHADOWACCESS");
    assert.equal(readFileSync(outside, "utf8"), "outside");
    assert.equal(f.calls.length, 2);
  });
}

test("ACL target replacement during the child is rejected and not cached", (t) => {
  const f = fixture(t);
  const exec = f.access.execFile;
  f.access.execFile = (file, args, options) => {
    const result = exec(file, args, options);
    if (file !== win32Tool("whoami.exe", ENV)) {
      renameSync(f.dir, join(f.base, "old"));
      mkdirSync(f.dir);
    }
    return result;
  };
  assert.throws(() => ensureShadowDir(f.dir, f.access), (error) => error.code === "ESHADOWACCESS");
  assert.equal(shadowAccessFused(), true);
});

test("failure before secret bytes removes the created empty file", (t) => {
  const f = fixture(t);
  const file = join(f.dir, "cut-1-12345678.txt");
  let written = false;
  assert.throws(() => writeShadowFile(file, "secret", { platform: "win32", runner({ kind, path }) {
    if (kind === "file") {
      assert.equal(readFileSync(path).length, 0);
      throw new Error("permission denied");
    }
    return true;
  } }, { write() { written = true; } }), (error) => error.code === "ESHADOWACCESS");
  assert.equal(written, false);
  assert.equal(existsSync(file), false);
});

test("#188 Huorong AMSI AccessViolation on PowerShell switches to AMSI-free icacls with SDDL verification without fusing", (t) => {
  const f = fixture(t);
  const icaclsExe = win32Tool("icacls.exe", ENV);
  const psExe = win32Tool("WindowsPowerShell\\v1.0\\powershell.exe", ENV);
  let psCalls = 0;
  let icaclsGrantCalls = 0;
  let icaclsSaveCalls = 0;
  f.access.execFile = (file, args) => {
    if (file === win32Tool("whoami.exe", ENV)) return `"DOMAIN\\user","${SID}"\r\n`;
    if (file === psExe) {
      psCalls += 1;
      const err = new Error("Command failed: powershell.exe");
      err.stderr = "System.AccessViolationException: at System.Management.Automation.AmsiUtils.AmsiNativeMethods.AmsiScanBuffer";
      err.status = 1;
      throw err;
    }
    if (file === icaclsExe) {
      if (args.includes("/save")) {
        icaclsSaveCalls += 1;
        const outFile = args[args.indexOf("/save") + 1];
        const sddl = `D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${SID})`;
        writeFileSync(outFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`dir\r\n${sddl}\r\n`, "utf16le")]));
        return "";
      }
      if (args.includes("/grant:r")) {
        icaclsGrantCalls += 1;
        assert.ok(args.includes("/inheritance:r"));
        assert.ok(args.includes(`*${SID}:(OI)(CI)F`));
        return "";
      }
    }
    throw new Error(`unexpected call: ${file}`);
  };

  for (let i = 0; i < 4; i += 1) {
    const sub = join(f.base, `sub-${i}`);
    mkdirSync(sub);
    ensureShadowDir(sub, f.access);
  }
  assert.equal(shadowAccessFused(), false);
  assert.equal(psCalls, 1, "subsequent directories should stay on native icacls after AMSI crash");
  assert.equal(icaclsGrantCalls, 4);
  assert.equal(icaclsSaveCalls, 4);
  assert.equal(isWindowsAmsiCrash({ status: -1073741819 }), true);
  assert.equal(isWindowsAmsiCrash({ status: 3221225477 }), true);
  assert.equal(isWindowsAmsiCrash(new Error("readback failed")), false);
});

for (const match of ["present", "absent", "ambiguous", "empty control"]) {
  test(`#201 icacls: LA needs the exact current SID on the target (${match})`, t => {
    const env = { ...ENV, SPINE_WINDOWS_ACL_ENGINE: "icacls" };
    const f = fixture(t, env);
    const sid = "S-1-5-21-100-200-300-500";
    const sddl = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)";
    assert.equal(verifyWindowsSddlDacl(sddl, sid, "dir").ok, false, "a RID alone cannot identify a local trustee");
    f.access.execFile = (file, args) => {
      if (file === win32Tool("whoami.exe", env)) return `"HOST\\admin","${sid}"\r\n`;
      assert.equal(file, win32Tool("icacls.exe", env));
      if (args.includes("/save")) writeFileSync(args[2], sddl);
      if (args.includes("/findsid")) {
        assert.equal(args[0], f.dir);
        if (match === "ambiguous") return "same response";
        if (match === "empty control" && args[2] === "*S-1-1-0") return "";
        if (args[2] === "*" + sid) return match === "absent" ? "absent" : "found";
        return args[2] === "*S-1-5-18" ? "found" : "absent";
      }
      return "";
    };
    if (match === "present") ensureShadowDir(f.dir, f.access);
    else assert.throws(() => ensureShadowDir(f.dir, f.access), { code: "ESHADOWACCESS" });
    assert.equal(shadowAccessFused(), match !== "present");
  });
}

test("timed reads fall back only before modifying a Windows ACL", (t) => {
  const f = fixture(t);
  const native = win32Tool("icacls.exe", ENV);
  const calls = [];
  let probe;
  const access = {
    ...f.access, preferIcacls: true,
    execFile(file, args, opts) {
      if (file !== native) return f.access.execFile(file, args, opts);
      if (args.includes("/grant:r")) { calls.push("grant"); return; }
      assert.ok(args.includes("/save"));
      calls.push("save");
      if (!probe || calls.includes("grant")) throw new Error("cannot save DACL");
      writeFileSync(args.at(-1), probe);
    },
  };
  ensureShadowDir(f.dir, access);
  assert.deepEqual(calls, ["save"], "unavailable scratch file");
  probe = `D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FA;;;${SID})(A;OICI;FA;;;WD)`;
  ensureShadowDir(join(f.base, "legacy"), access);
  probe = `D:AI(A;OICIID;FA;;;BA)(A;OICI;FA;;;SY)(A;OICIID;FA;;;${SID})`;
  ensureShadowDir(join(f.base, "mixed"), access);
  ensureShadowDir(join(f.base, "regular"), { ...f.access, execFile: access.execFile });
  ensureShadowDir(join(f.base, "configured"), {
    ...access, env: { ...ENV, Spine_Windows_Acl_Engine: "powershell" },
  });
  assert.deepEqual(calls, ["save", "save", "save"]);
  assert.equal(f.actions.length, 5, "PowerShell verifies each directory");
  probe = `D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FA;;;${SID})`;
  ensureShadowDir(join(f.base, "protected"), access);
  assert.deepEqual(calls.slice(3), ["save"]);
  assert.equal(f.actions.length, 5, "no writes for a protected directory");
  probe = `D:AI(A;ID;FA;;;BA)(A;ID;FA;;;SY)(A;ID;FA;;;${SID})`;
  const old = join(f.dir, "old.raw");
  writeFileSync(old, "old");
  assert.throws(() => tightenShadow(old, "file", access), { code: "ESHADOWACCESS" });
  assert.deepEqual(calls.slice(4), ["save", "grant", "save"]);
  assert.equal(f.actions.length, 5, "no fallback after a grant");
  assert.ok(shadowAccessFused());
});

test("#188 SPINE_WINDOWS_ACL_ENGINE=icacls skips PowerShell, strips legacy ACE via /restore, and fails closed on bad SDDL", (t) => {
  const env = { ...ENV, SPINE_WINDOWS_ACL_ENGINE: "icacls" };
  const f = fixture(t, env);
  const icaclsExe = win32Tool("icacls.exe", env);
  const psExe = win32Tool("WindowsPowerShell\\v1.0\\powershell.exe", env);
  let restored = false;
  f.access.execFile = (file, args) => {
    assert.notEqual(file, psExe, "PowerShell must not be spawned when SPINE_WINDOWS_ACL_ENGINE=icacls");
    if (file === win32Tool("whoami.exe", env)) return `"DOMAIN\\user","${SID}"\r\n`;
    if (file === icaclsExe) {
      if (args.includes("/restore")) {
        restored = true;
        return "";
      }
      if (args.includes("/save")) {
        const outFile = args[args.indexOf("/save") + 1];
        const sddl = restored
          ? `D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${SID})`
          : `D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${SID})(A;OICI;FA;;;WD)`;
        writeFileSync(outFile, `${sddl}\r\n`);
        return "";
      }
      if (args.includes("/grant:r")) return "";
    }
    throw new Error(`unexpected call: ${file}`);
  };
  ensureShadowDir(f.dir, f.access);
  assert.equal(restored, true);
  assert.equal(shadowAccessFused(), false);

  // Strict SDDL verifier rejects unprotected, inherited, deny, or extra-trustee DACLs.
  assert.equal(verifyWindowsSddlDacl(`D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${SID})`, SID, "dir").ok, true);
  assert.equal(verifyWindowsSddlDacl(`D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${SID})`, SID, "file").ok, true);
  assert.equal(verifyWindowsSddlDacl(`D:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${SID})`, SID, "dir").ok, false);
  assert.equal(verifyWindowsSddlDacl(`D:P(A;OICIID;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${SID})`, SID, "dir").ok, false);
  assert.equal(verifyWindowsSddlDacl(`D:P(D;OICI;FA;;;WD)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${SID})`, SID, "dir").ok, false);

  // If even after /restore the readback SDDL is unsafe, fail closed and fuse.
  const badDir = join(f.base, "bad");
  mkdirSync(badDir);
  f.access.execFile = (file, args) => {
    if (file === icaclsExe && args.includes("/save")) {
      const outFile = args[args.indexOf("/save") + 1];
      writeFileSync(outFile, `D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${SID})(A;OICI;FA;;;WD)\r\n`);
      return "";
    }
    return "";
  };
  assert.throws(() => ensureShadowDir(badDir, f.access), (err) => err.code === "ESHADOWACCESS");
  assert.equal(shadowAccessFused(), true);
});

for (const race of [false, true]) test(`#80 Windows raw publication loses EEXIST before metadata, concurrent arrival=${race}`, t => {
  const { dir: root, access } = fixture(t);
  const dir = join(root, "session"), toolCallId = "contended", text = "first writer";
  const file = join(dir, rawName(toolCallId)), meta = file + ".meta.json";
  const publish = () => writeFileSync(meta, JSON.stringify({
    toolCallId, bytes: Buffer.byteLength(text), sha256: contentHash(text),
  }), { flag: "wx", mode: 0o600 });
  const capture = () => captureOwnedToolResult({ root, dir, access, toolCallId, text });
  const link = fs.linkSync, stat = fs.lstatSync;
  let contended = false, landed = false;
  const onLink = t.mock.method(fs, "linkSync", (src, dst) => {
    if (dst === file && !contended) {
      writeFileSync(file, text, { flag: "wx", mode: 0o600 });
      contended = true;
    }
    return link(src, dst);
  });
  const onStat = t.mock.method(fs, "lstatSync", (path, ...args) => {
    try { return stat(path, ...args); }
    catch (error) {
      if (race && contended && path === meta && error.code === "ENOENT" && !landed) {
        publish();
        landed = true;
      }
      throw error;
    }
  });
  syncBuiltinESMExports();
  let result;
  try { result = capture(); }
  finally { onLink.mock.restore(); onStat.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(contended, true);
  assert.equal(landed, race);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "missing-meta");
  assert.equal(result.retryable, true);
  assert.equal(readFileSync(file, "utf8"), text);
  assert.equal(shadowAccessFused(), false);
  if (!race) publish();
  assert.equal(capture().ok, true);
});

for (const vanish of [2, 3]) test("#204 missing raw before Windows ACL lookup " + vanish + " leaves access enabled", t => {
  const { dir, actions, access } = fixture(t);
  ensureShadowDir(dir, access);
  const file = join(dir, rawName("recalled"));
  writeFileSync(file, "raw");
  const stat = fs.lstatSync;
  let probes = 0;
  const mock = t.mock.method(fs, "lstatSync", (target, ...args) => {
    if (target === file && ++probes === vanish) unlinkSync(file);
    return stat(target, ...args);
  });
  syncBuiltinESMExports();
  try {
    const result = readRawToolResult({ dir, toolCallId: "recalled", access });
    assert.equal(result.reason, "missing-file");
    assert.ok(probes > vanish);
    assert.equal(shadowAccessFused(), false);
    assert.equal(actions.length, 1);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

for (const bound of [false, true]) for (const vanish of [1, 2, 3]) {
  test(`#204 #206 missing metadata before Windows ACL lookup ${vanish}, bound=${bound}`, t => {
    const { dir, actions, access } = fixture(t);
    ensureShadowDir(dir, access);
    const file = join(dir, rawName("recalled")), meta = file + ".meta.json";
    writeFileSync(file, "raw");
    writeFileSync(meta, "{}");
    const expectedDirIdentity = bound ? directoryIdentity(dir) : undefined;
    const stat = fs.lstatSync;
    let probes = 0;
    const mock = t.mock.method(fs, "lstatSync", (target, ...args) => {
      if (target === meta && ++probes === vanish) unlinkSync(meta);
      return stat(target, ...args);
    });
    syncBuiltinESMExports();
    try {
      const result = readRawToolResult({ dir, toolCallId: "recalled", access, expectedDirIdentity });
      assert.equal(result.reason, "missing-file");
      assert.equal(result.retryable, true);
      assert.ok(probes > vanish);
      assert.equal(shadowAccessFused(), false);
      assert.deepEqual(actions.map(action => action.path), [dir, file]);
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  });
}

for (const [probe, bound] of [[2, false], [1, false], [1, true]]) for (const fault of ["EACCES", "parent swap"]) {
  test(`#204 #206 Windows metadata ACL fails closed on ${fault} at probe ${probe}, bound=${bound}`, t => {
    const { dir, access } = fixture(t);
    ensureShadowDir(dir, access);
    const file = join(dir, rawName("recalled")), meta = file + ".meta.json";
    writeFileSync(file, "raw");
    writeFileSync(meta, "{}");
    const expectedDirIdentity = bound ? directoryIdentity(dir) : undefined;
    const stat = fs.lstatSync;
    let probes = 0;
    const mock = t.mock.method(fs, "lstatSync", (target, ...args) => {
      if (target === meta && (++probes === probe || (probe === 1 && fault === "EACCES"))) {
        if (fault === "EACCES") throw Object.assign(Error("denied"), { code: "EACCES" });
        renameSync(dir, dir + "-old");
        mkdirSync(dir);
      }
      return stat(target, ...args);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => readRawToolResult({ dir, toolCallId: "recalled", access, expectedDirIdentity }), { code: "ESHADOWACCESS" });
      assert.ok(probes >= probe);
      assert.equal(shadowAccessFused(), true);
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  });
}
