"""Reproduce the host peer set independently of the plugin's devDependencies."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

REPO = Path(__file__).resolve().parents[1]
NPM = shutil.which("npm.cmd" if os.name == "nt" else "npm")
# Cordis, plugin-loader, plugin-include, plugin-group, schemastery
HOST = {
    "0.2.0-rc.2": ("4.0.4", "1.0.5", "1.0.9", "1.0.4", "3.18.4"),
    "0.2.2-rc.1": ("4.1.0", "1.1.0", "1.1.0", "1.1.0", "3.19.0"),
    "0.3.0-rc.2": ("4.2.0", "1.2.0", "1.2.0", "1.2.0", "3.20.1"),
    "0.3.0-rc.3": ("4.2.1", "1.2.1", "1.2.1", "1.2.1", "3.20.1"),
    "0.3.0-rc.4": ("4.2.1", "1.2.1", "1.2.1", "1.2.1", "3.20.1"),
    "0.3.0-rc.5": ("4.2.1", "1.2.1", "1.2.1", "1.2.1", "3.20.1"),
    "0.4.0-alpha.1": ("4.2.2-alpha.3", "1.2.2-alpha.3", "1.2.2-alpha.3", "1.2.2-alpha.3", "3.20.2-alpha.3"),
    "0.4.0-rc.1": ("4.3.0", "1.3.0", "1.3.0", "1.3.0", "3.21.0"),
    "0.4.1-alpha.1": ("4.3.1-alpha.1", "1.3.1-alpha.1", "1.3.1-alpha.1", "1.3.1-alpha.1", "3.21.1-alpha.1"),
}
DOCK_HOSTS = {"0.3.0-rc.5", "0.4.0-alpha.1", "0.4.0-rc.1", "0.4.1-alpha.1"}


def peers(version):
    names = ["cordis", "cordis-plugin-loader", "cordis-plugin-include", "cordis-plugin-group", "schemastery"]
    versions = dict(zip(names, HOST[version], strict=True))
    modules = """agent agent-preset-registry brand commands command-compact compaction
        compaction-tool-result-pruner compaction-basic llm session session-projection
        scope system-prompt tools token-meter""".split()
    modules += """ptc-runtime ptc-runtime-node sandbox sandbox-policy fs subprocess
        subprocess-local http-proxy session-persistence session-persistence-jsonl
        session-format-catalog""".split()
    if version == "0.3.0-rc.4":
        modules += ["agent-loop", "tool-registry-native"]
    if version == "0.2.2-rc.1":
        modules += ["tool-executor-ptc", "working-directory"]
    if version == "0.2.0-rc.2":
        modules += """invariants typert-protocol util-values
            user-approval settings attachment compaction-image-offload llm-retry timeout""".split()
    else:
        modules += """attachment app-boot compaction-image-offload config-editor home-paths
            launch-environment llm-retry settings timeout typert-protocol user-approval""".split()
    if version.startswith(("0.3.", "0.4.")):
        modules += """session-store session-data tool-todo tool-registry-ptc working-directory""".split()
    if version in DOCK_HOSTS:
        modules += ["host-webserver", "client-ui-conversation"]
    versions.update({"dsh-" + name: version for name in modules})
    return ["@deepseek-ai/" + name + "@" + v for name, v in versions.items()] + [
        "js-yaml@4.3.3", "semver@7.8.6", "react@19",
    ]


def run(root, *command, capture=False):
    print("+", *command, flush=True)
    return subprocess.run(command, cwd=root, check=True, text=True,
                          stdout=subprocess.PIPE if capture else None).stdout


def check(root, version):
    (root / "package.json").write_text('{"private":true}', encoding="utf-8")
    os.environ["SPINE_SHADOW_DIR"] = str(root / "shadow")
    # Historical host fixtures have incomplete upstream peer metadata. Validate
    # this plugin's peers independently against each installed host below.
    args = ["install", "--no-audit", "--no-fund", "--no-save", "--no-package-lock",
            "--legacy-peer-deps", "--registry=https://registry.npmjs.org", *peers(version)]
    compat = version == "0.2.2-rc.1"
    packed = json.loads(run(REPO, NPM, "pack", "--json", "--pack-destination", str(root), capture=True))
    # npm 12 keys pack results by package name. Earlier npm returns a list.
    pack, = packed.values() if isinstance(packed, dict) else packed
    args.append(str(root / pack["filename"]))
    run(root, NPM, *args)
    if version.startswith("0.2."):
        # Keep the checkout, including docs and fixtures, intact for source gates.
        source = root / "source"
        shutil.copytree(REPO, source, ignore=shutil.ignore_patterns(".git", "node_modules", "__pycache__"))
        if compat:
            run(source, NPM, "run", "test:compat41")
        if os.name == "nt" and not compat:
            run(source, "node", "test/native-acl.mjs")
            # Exercise NTFS publication and open-handle races before the full suite.
            run(source, "node", "--test",
                "--test-name-pattern=^Round (17|18|19|20|23|26) invariants|^two Node processes publish parseable cursors",
                "test/issue-80.mjs", "test/shadow-lifecycle.mjs")
        if not compat:
            run(source, NPM, "run", "test:gate")
            run(source, NPM, "run", "test:penro")
    package = root / "node_modules/dsh-live-compact"
    for item in pack["files"]:
        path = item["path"]
        if (package / path).read_bytes() != (REPO / path).read_bytes():
            raise ValueError("packed file mismatch: " + path)
    print("Verified packed files:", len(pack["files"]), flush=True)
    shutil.copytree(REPO / "test", package / "test")
    run(package, "node", "--test", "test/peer-dependencies.test.mjs")
    cli = root / "node_modules/.bin" / ("dsh-live-compact.cmd" if os.name == "nt" else "dsh-live-compact")
    os.environ["SPINE_SHADOW_DIR"] = str(root / "empty")
    if run(root, str(cli), "--version", capture=True).strip() != pack["version"]:
        raise ValueError("CLI version mismatch")
    run(root, str(cli), "stats")
    run(root, str(cli), "stats", "--json")
    run(package, "node", "--test", "test/public-exports.test.mjs")
    run(package, NPM, "run", "test:penro")
    if version in ("0.4.0-rc.1", "0.4.1-alpha.1"):
        print("Verify SQLite archive takeover on the packaged plugin", flush=True)
        subprocess.run(["node", "--test", "test/penro-hybrid.mjs", "test/fork-host04.test.mjs",
                        "test/precise-preview.test.mjs", "test/precise-query.test.mjs",
                        "test/issue-162.test.mjs", "test/issue-141-dsh04.test.mjs",
                        "test/economics-regimes-and-246.test.mjs", "test/preset-group.test.mjs"],
                       cwd=package, check=True, env={**os.environ, "SPINE_TEST_SQLITE_ACTIVE": "1", "SPINE_SQLITE": "1"})
    run(package, NPM, "run", "test:release124")
    run(package, NPM, "run", "test:release131")
    run(package, NPM, "run", "test:release133")
    if version == "0.3.0-rc.4":
        run(package, NPM, "run", "test:evidence")
    if version.startswith(("0.3.", "0.4.")):
        if version in DOCK_HOSTS:
            run(package, "node", "test/ci-dock.mjs", version)
        run(package, NPM, "run", "test:compat03")
        run(package, NPM, "run", "test:issue104")
        run(package, "node", "test/ci-v4.mjs", str(root / "logs"))
        run(root, str(cli), "repair-v4", "--dry-run", str(root / "logs"))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="lc-") as temp:
        check(Path(temp), sys.argv[1])
