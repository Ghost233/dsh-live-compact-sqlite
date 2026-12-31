import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { load } from "js-yaml";
import semver from "semver";

const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const manifest = JSON.parse(read("package.json"));
const lock = JSON.parse(read("package-lock.json"));
const workflow = load(read(".github/workflows/publish.yml"));
const job = workflow.jobs.publish;
const verify = job.steps.find((step) => step.name === "Verify the release tag");
const publish = job.steps.find((step) => step.name === "Publish with provenance");
const tagCheck = verify.run.match(/node <<'NODE'\n([\s\S]+?)\nNODE(?:\n|$)/)?.[1];
const expression = (source, context) => runInNewContext(
  source.replace(/^\$\{\{\s*|\s*\}\}$/g, ""), context,
);

function event({ name = "release", prerelease = false, refType = "tag", tag = "v" + manifest.version,
  dryRun = true } = {}) {
  return {
    github: {
      repository: 'Tranquillitatis-Lab/dsh-live-compact',
      event_name: name,
      // GitHub expressions resolve a missing event property to an empty value.
      event: { release: name === "release" ? { prerelease, tag_name: tag } : {} },
      ref_type: refType,
      ref_name: tag,
    },
    inputs: name === "workflow_dispatch" ? { dry_run: dryRun } : {},
  };
}

function validateTag(context, version = manifest.version) {
  assert.ok(tagCheck, "exercise the workflow's actual Node tag check");
  const env = { GITHUB_REF_TYPE: context.github.ref_type };
  for (const [name, value] of Object.entries(verify.env)) env[name] = String(expression(value, context));
  runInNewContext(tagCheck, {
    process: { env },
    require(path) {
      assert.equal(path, "./package.json");
      return { version };
    },
  });
}

test("a stable-tag GitHub prerelease is blocked independently by the job and tag check (#192)", () => {
  const prerelease = event({ prerelease: true });
  assert.equal(expression(job.if, prerelease), false);
  assert.throws(() => validateTag(prerelease), /Prereleases cannot publish/);
  const fork = event();
  fork.github.repository = "Ghost233/dsh-live-compact-sqlite";
  assert.equal(expression(job.if, fork), false);
  const stable = event();
  assert.equal(expression(job.if, stable), true);
  assert.doesNotThrow(() => validateTag(stable));
  assert.equal(expression(publish.if, stable), true);
});

test("manual dispatch defaults to a branch dry-run and live publication requires the exact stable tag", () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.dry_run.type, "boolean");
  assert.equal(workflow.on.workflow_dispatch.inputs.dry_run.default, true);
  assert.deepEqual(workflow.on.release.types, ["published"]);
  const preview = event({ name: "workflow_dispatch", refType: "branch", tag: "main" });
  assert.equal(expression(job.if, preview), true);
  assert.doesNotThrow(() => validateTag(preview));
  assert.equal(expression(publish.if, preview), false);
  const branchPublish = event({ name: "workflow_dispatch", refType: "branch", tag: "main", dryRun: false });
  assert.throws(() => validateTag(branchPublish), /Select the release tag/);
  const tagPublish = event({ name: "workflow_dispatch", dryRun: false });
  assert.doesNotThrow(() => validateTag(tagPublish));
  assert.equal(expression(publish.if, tagPublish), true);
  assert.throws(() => validateTag(event({ tag: "v0.0.0" })), /Select the release tag/);
  assert.throws(() => validateTag(event(), manifest.version + "-rc.1"), /Expected a stable package version/);
});

test("engine and peer ranges accept every tested host with ordinary npm prerelease semantics", () => {
  const hosts = ["0.2.0-rc.2", "0.2.2-rc.1", "0.3.0-rc.2", "0.3.0-rc.3",
    "0.3.0-rc.4", "0.3.0-rc.5", "0.4.0-alpha.1", "0.4.0-rc.1", "0.4.0",
    "0.4.1-alpha.1", "0.4.1-alpha.2", "0.4.1", "0.4.2"];
  const ranges = [manifest.engines.dsh, ...["compaction", "compaction-basic", "llm"]
    .map((name) => manifest.peerDependencies["@deepseek-ai/dsh-" + name])];
  for (const range of ranges) {
    for (const version of hosts) assert.equal(semver.satisfies(version, range), true, `${version}: ${range}`);
    for (const version of ["0.2.2-rc.2", "0.4.1-alpha.0", "0.5.0-alpha.1", "0.5.0"]) {
      assert.equal(semver.satisfies(version, range), false, "do not opt into untested prereleases: " + version);
    }
  }
  const schema = manifest.peerDependencies["@deepseek-ai/schemastery"];
  for (const version of ["3.18.4", "3.19.0", "3.20.1", "3.20.2-alpha.3", "3.21.0", "3.21.1-alpha.1", "3.21.1-alpha.2"]) {
    assert.equal(semver.satisfies(version, schema), true, version);
  }
  assert.equal(semver.satisfies("3.20.2-alpha.4", schema), false);
  assert.equal(semver.satisfies("4.0.0-alpha.1", schema), false);
  const ci = read("test/ci.py");
  assert.ok(ci.includes('run(package, "node", "--test", "test/peer-dependencies.test.mjs")'),
    "every packed host must independently validate this plugin's real peer versions");
});

test("CI covers the tested 0.4 hosts and publishing uses Node 24 with its bundled npm", () => {
  const compat = load(read(".github/workflows/ci.yml")).jobs["dsh04-compatibility"];
  assert.deepEqual(compat.strategy.matrix.dsh04, ["0.4.0-alpha.1", "0.4.0-rc.1", "0.4.1-alpha.1"]);
  assert.ok(compat.steps.some(step => step.run === "python test/ci.py ${{ matrix.dsh04 }}"));
  assert.equal(job.steps.find(step => step.uses?.startsWith("actions/setup-node@")).with["node-version"], "24");
  assert.ok(!job.steps.some(step => /npm install -g npm/.test(step.run)));
  assert.ok(manifest.files.includes("penro-subagents.js"));
});

test("the versioned operation helper ships its runtime and adjacent types (#175, #176)", async () => {
  assert.equal(manifest.exports["./tool-operation"], "./penro-tool-operation.js");
  assert.ok(manifest.files.includes("penro-*.js"));
  assert.ok(manifest.files.includes("penro-tool-operation.d.ts"));
  assert.match(read("penro-tool-operation.d.ts"), /export declare function toolOperation\(/);
  const { toolOperation } = await import("dsh-live-compact/tool-operation");
  const op = { operation: "read", mutates: false, resultKind: "content" };
  assert.deepEqual(toolOperation(op), { toolOperation: { version: 1, ...op } });
});

test("the clean-install lock declares the real regression modules and matches release metadata", async () => {
  assert.equal(lock.version, manifest.version);
  for (const field of ["version", "engines", "peerDependencies", "devDependencies"]) {
    assert.deepEqual(lock.packages[""][field], manifest[field], field);
  }
  const dependencies = {
    "@deepseek-ai/cordis-plugin-include": "1.0.9",
    "@deepseek-ai/cordis-plugin-loader": "1.0.5",
    "@deepseek-ai/dsh-compaction-image-offload": "0.2.0-rc.2",
    "@deepseek-ai/dsh-tools": "0.2.0-rc.2",
  };
  for (const [name, version] of Object.entries(dependencies)) {
    assert.equal(manifest.devDependencies[name], version, name);
    assert.equal(lock.packages["node_modules/" + name]?.version, version, name);
  }
  const tools = await import("@deepseek-ai/dsh-tools");
  const loader = await import("@deepseek-ai/cordis-plugin-loader");
  const include = await import("@deepseek-ai/cordis-plugin-include");
  assert.equal(typeof tools.ToolRuntime, "function");
  assert.equal(typeof loader.default, "function");
  assert.equal(typeof loader.EntryTree, "function");
  assert.equal(typeof loader.Group, "function");
  assert.equal(typeof include.default, "function");
  assert.ok(manifest.scripts["test:gate"].includes("npm run test:metadata133"));
  assert.ok(manifest.scripts["test:gate"].includes("test/economics-regimes-and-246.test.mjs"));
  assert.ok(manifest.files.includes("README.en.md"));
  assert.ok(!manifest.scripts["test:release133"].includes("release-metadata"),
    "packed-package CI must not require source-only workflow files");
});

test("public installation examples match this release and omit private fixture routes (#16, #17)", () => {
  const readme = read("README.md");
  const upstreamVersion = read("CHANGELOG.md").match(/^## .*?(\d+\.\d+\.\d+)/m)[1];
  const client = read("client.js");
  assert.ok(client.includes(`const packageVersion = "${manifest.version}", upstreamVersion = "${upstreamVersion}";`));
  assert.equal(client.split("v${upstreamVersion}").length - 1, 2, "Chinese and English upstream badges");
  assert.equal(client.split("Live Compact SQLite v${packageVersion}").length - 1, 2, "Chinese and English loaded labels");
  assert.ok(readme.startsWith(`## ${manifest.version} · 上游 v${upstreamVersion}`));
  assert.ok(readme.includes(`当前同步上游 **${upstreamVersion}**`));
  assert.ok(readme.includes("当前 **`" + manifest.version + "`** 基于上游 `" + upstreamVersion + "`"));
  const asset = `/releases/download/v${manifest.version}/dsh-live-compact-${manifest.version}.tgz`;
  assert.equal(readme.split(asset).length - 1, 2);
  const install = "dsh plugin --profile web add dsh-live-compact";
  for (const [path, heading] of [["README.md", "安装"], ["README.en.md", "Installation"]]) {
    const readme = read(path).split("以下为**上游文档原文**").pop().trim().replaceAll("\r\n", "\n");
    assert.ok(readme.split("\n").find(line => line.startsWith("# ")).endsWith(" v" + upstreamVersion), path + " current title");
    const row = readme.split("\n").find(line => line.startsWith("| **DSH Live Compact**"));
    assert.ok(row?.includes("`v" + upstreamVersion + "`"), path + " current version table");
    assert.ok(row.includes("`" + install + "`"), path + " family installation command");
    const section = readme.split(/^## /m).find(part => part.startsWith(heading + "\n"));
    assert.ok(section?.split("\n").includes(install), path + " unpinned web installation command");
    assert.doesNotMatch(readme, /\bdsh-live-compact@/, path + " must not pin the package");
  }
  assert.equal(read("CHANGELOG.md").match(/^## (\S+)/m)?.[1], upstreamVersion, "latest changelog version");
  const privateRoute = ["gpt", "6.3", "astra"].join("-");
  const localPrefix = ["", "Users", ""].join("/");
  for (const path of ["README.md", "README.en.md", "test/automatic-ownership.test.mjs", ".github/workflows/publish.yml",
    "package.json", "package-lock.json", "test/ci.py"]) {
    const text = read(path);
    assert.ok(!text.includes(privateRoute), "private route in " + path);
    assert.ok(!text.includes(localPrefix), "machine-specific path in " + path);
  }
});
