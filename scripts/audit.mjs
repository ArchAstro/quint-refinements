#!/usr/bin/env node
// `npm audit --audit-level=high` with a short, dated allowlist.
//
// tar: @informalsystems/quint (0.33.0 through 0.35.0) pins `tar ^7.5.13`, and
// every advisory against tar 7.x is fixed only in tar >= 8.0.2. Overriding tar
// to 8 breaks Quint: its Apalache download (dist/src/apalache.js) calls
// `tar.extract({ cwd, strict: true })` as a stream, which tar 8 rejects with
// "extract needs input or file", so `quint verify` fails. Quint uses tar only
// to unpack Apalache's own GitHub release. Remove this entry when Quint accepts
// tar 8; the check fails after the expiry date so it cannot be forgotten.
//
// Fails on any high or critical advisory whose package is not allowed here,
// and on any allowlist entry past its expiry. `--prefix <dir>` audits another
// install (packages/compiler/cli.test.mjs audits a packed consumer install).

import { spawnSync } from "node:child_process";

const allow = {
  tar: { expires: "2027-01-31", reason: "Quint pins tar ^7.5.13; tar 8 breaks quint verify" },
};
const failing = new Set(["high", "critical"]);
const today = new Date().toISOString().slice(0, 10);

for (const [name, entry] of Object.entries(allow)) {
  if (today > entry.expires) {
    console.error(`audit allowlist entry for ${name} expired on ${entry.expires}: ${entry.reason}`);
    process.exit(1);
  }
}

const prefixAt = process.argv.indexOf("--prefix");
const prefix = prefixAt === -1 ? [] : ["--prefix", process.argv[prefixAt + 1]];
const result = spawnSync("npm", ["audit", "--json", ...prefix], { encoding: "utf8", shell: process.platform === "win32" });
let report;
try {
  report = JSON.parse(result.stdout);
} catch {
  console.error(result.stdout, result.stderr);
  console.error("npm audit did not return JSON");
  process.exit(1);
}
if (report.error) {
  console.error(JSON.stringify(report.error, null, 2));
  process.exit(1);
}

// A vulnerability is allowed only when every advisory behind it comes from an
// allowed package (a dependent like quint lists the package name as a string).
const allowedVia = (via) =>
  via.every((v) => (typeof v === "string" ? v in allow : v.name in allow));

const blocking = [];
for (const [name, vuln] of Object.entries(report.vulnerabilities ?? {})) {
  if (!failing.has(vuln.severity)) continue;
  if (allowedVia(vuln.via)) {
    console.log(`allowed until ${allow[name]?.expires ?? "(via allowed package)"}: ${name} ${vuln.severity} ${vuln.range}`);
    continue;
  }
  blocking.push(`${name} ${vuln.severity} ${vuln.range}`);
}

if (blocking.length > 0) {
  console.error(`npm audit: ${blocking.length} high or critical vulnerabilities:`);
  for (const line of blocking) console.error(`  ${line}`);
  console.error("Run `npm audit` for details.");
  process.exit(1);
}
console.log("npm audit: no high or critical vulnerabilities outside the allowlist");
