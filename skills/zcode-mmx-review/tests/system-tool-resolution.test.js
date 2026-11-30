"use strict";
// Cross-skill source guard. Every Windows system tool the production scripts
// start is resolved absolutely, never by its bare name: under a durable job
// the PATH holds only the Node directory, where a bare "taskkill.exe" is
// never found (V2.2.2 W1: the batch tree was never signalled and the worker
// crashed), and on any host a bare name lets whatever comes first on PATH
// answer to it. A resolver may still be handed the bare name; what must not
// exist is a process-spawning call that receives it directly.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const skills = path.resolve(__dirname, "..", "..");
const PRODUCTION = ["mmx", "zcode", "zcode-mmx-review"].flatMap(skill =>
  fs.readdirSync(path.join(skills, skill, "scripts")).filter(name => /\.m?js$/.test(name) && !/\.test\./.test(name))
    .map(name => path.join(skill, "scripts", name)));
const SPAWNERS = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "killTree", "killTreeSync"];
const BARE_SYSTEM_TOOL = new RegExp(`\\b(${SPAWNERS.join("|")})\\(\\s*["'](taskkill|powershell|pwsh)(\\.exe)?["']`, "i");

test("no production script starts a Windows system tool by its bare name", () => {
  assert.ok(PRODUCTION.length >= 10, "the three skills' scripts must be scanned");
  const offenders = PRODUCTION.filter(file => BARE_SYSTEM_TOOL.test(fs.readFileSync(path.join(skills, file), "utf8")));
  assert.deepEqual(offenders, [], "resolve taskkill.exe / powershell.exe below SystemRoot instead");
});

test("every absolute system-tool resolver falls back to the Windows directory, not to a bare name", () => {
  // The four resolvers shared by the production scripts agree on one shape.
  const RESOLVER = /function (systemTool|sysTool)\(name\) \{\s*\n\s*const file = path\.join\(process\.env\.SystemRoot \|\| process\.env\.WINDIR \|\| "C:\\\\Windows", "System32", name\);\s*\n\s*return fs\.existsSync\(file\) \? file : null;\s*\n\s*\}/;
  for (const file of ["mmx/scripts/mmx-job.js", "mmx/scripts/batch-safety.js", "mmx/scripts/mmx-chat.js",
    "zcode/scripts/batch-safety.js", "zcode/scripts/zcode-chat.js"]) {
    assert.ok(RESOLVER.test(fs.readFileSync(path.join(skills, file), "utf8")), `${file}: resolver shape changed`);
  }
  // mcode-verify.js spells its resolver differently; it must still return the
  // absolute path or nothing.
  const verify = fs.readFileSync(path.join(skills, "mmx/scripts/mcode-verify.js"), "utf8");
  assert.match(verify, /function sysTool\(/);
  assert.match(verify, /sysTool\('taskkill\.exe'\)/);
  assert.doesNotMatch(verify, BARE_SYSTEM_TOOL);
});
