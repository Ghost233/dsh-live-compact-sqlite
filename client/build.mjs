// DSH loads the package's ./client as a single script without relative imports.
import { readFileSync, writeFileSync } from "node:fs";
const bundle = new URL("../client.js", import.meta.url);
const source = readFileSync(new URL("live-compact-dock.js", import.meta.url), "utf8").trimEnd();
const text = readFileSync(bundle, "utf8");
const beginMarker = "    // BEGIN GENERATED DOCK — npm run build:client";
const endMarker = "    // END GENERATED DOCK";
const start = text.indexOf(beginMarker);
const end = text.indexOf(endMarker);
if (start < 0 || end <= start || start !== text.lastIndexOf(beginMarker) || end !== text.lastIndexOf(endMarker)) {
  throw Error("Expected one ordered pair of client dock boundaries");
}
const eol = text.startsWith("\r\n", start + beginMarker.length) ? "\r\n" : "\n";
const lines = source.split(/\r?\n/).map(line => line ? "    " + line : "");
const generated = [beginMarker, ...lines, ""].join(eol);
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const upstream = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8").match(/^## v?([0-9]+[.][0-9]+[.][0-9]+)(?: |$)/m)?.[1];
if (!upstream || !/^[0-9]+[.][0-9]+[.][0-9]+$/.test(version)) throw Error("Invalid Live Compact version");
const versions = `    const packageVersion = "${version}", upstreamVersion = "${upstream}";`;
const next = (text.slice(0, start) + generated + text.slice(end))
  .replace(/^    const packageVersion = .*?;$/m, versions);
if (!next.includes(versions)) throw Error("Missing client version declaration");
if (next !== text) writeFileSync(bundle, next);
