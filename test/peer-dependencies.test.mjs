import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import semver from "semver";

const require = createRequire(import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const versionOf = (name) => JSON.parse(readFileSync(require.resolve(name + "/package.json"), "utf8")).version;

for (const [name, range] of Object.entries(manifest.peerDependencies)) {
  test("installed host satisfies the plugin peer " + name, () => {
    const version = versionOf(name);
    assert.equal(semver.satisfies(version, range), true, `${name}@${version} does not satisfy ${range}`);
  });
}

test("installed Node and DSH host satisfy the declared engines", () => {
  assert.equal(semver.satisfies(process.version, manifest.engines.node), true);
  const version = versionOf("@deepseek-ai/dsh-compaction-basic");
  assert.equal(semver.satisfies(version, manifest.engines.dsh), true,
    `DSH ${version} does not satisfy ${manifest.engines.dsh}`);
});
