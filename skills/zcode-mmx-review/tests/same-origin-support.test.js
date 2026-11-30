"use strict";
// Cross-skill source guards. Two kinds of code exist on purpose as one copy
// per independently installed skill: the shared helpers of the production
// scripts and the test support files. A fix applied to one copy and not the
// others is how the Windows follow-ups of PR #42 came about (a bare-name
// taskkill in one copy, an older pid probe in another). These guards fail
// when copies drift apart, so a change has to be made everywhere at once.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const skills = path.resolve(__dirname, "..", "..");
const read = file => fs.readFileSync(path.join(skills, file), "utf8").replace(/\r\n/g, "\n");
const PRODUCTION = ["mmx", "zcode", "zcode-mmx-review"].flatMap(skill =>
  fs.readdirSync(path.join(skills, skill, "scripts")).filter(name => /\.m?js$/.test(name) && !/\.test\./.test(name))
    .map(name => path.join(skill, "scripts", name)));
const SPAWNERS = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "killTree", "killTreeSync"];
const BARE_SYSTEM_TOOL = new RegExp(`\\b(${SPAWNERS.join("|")})\\(\\s*["'](taskkill|powershell|pwsh)(\\.exe)?["']`, "i");
const RESOLVERS = ["mmx/scripts/mmx-job.js", "mmx/scripts/batch-safety.js", "mmx/scripts/mmx-chat.js",
  "zcode/scripts/batch-safety.js", "zcode/scripts/zcode-chat.js"];
const SUPPORT = ["env.js", "offline-test.js", "teardown.js"];
const SUITES = ["zcode", "mmx", "zcode-mmx-review"];
// A top-level function's text, from its head to the closing brace at column 0.
const functionText = (source, name) => {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  if (start < 0) return null;
  const end = source.indexOf("\n}\n", start);
  return source.slice(start, end + 3);
};

test("no production script starts a Windows system tool by its bare name", () => {
  assert.ok(PRODUCTION.length >= 10, "the three skills' scripts must be scanned");
  const offenders = PRODUCTION.filter(file => BARE_SYSTEM_TOOL.test(read(file)));
  assert.deepEqual(offenders, [], "resolve taskkill.exe / powershell.exe below SystemRoot instead");
});

test("the system-tool resolver is one identical function in every skill that needs it", () => {
  const bodies = RESOLVERS.map(file => functionText(read(file), "systemTool"));
  for (const [i, body] of bodies.entries()) assert.ok(body, `${RESOLVERS[i]} defines systemTool()`);
  assert.equal(new Set(bodies).size, 1, "the copies drifted apart:\n" + bodies.map((b, i) => `${RESOLVERS[i]}:\n${b}`).join("\n"));
  const body = bodies[0];
  // The shape that matters: absolute only, a regular file only, null otherwise.
  assert.match(body, /if \(!path\.isAbsolute\(file\)\) return null;/);
  assert.match(body, /lstatSync\(file\)\.isFile\(\) \? file : null/);
  assert.doesNotMatch(body, /existsSync/);
  // mcode-verify.js keeps its own resolver (it answers the bare name off
  // Windows) with the same two checks.
  const verify = read("mmx/scripts/mcode-verify.js");
  const sysTool = functionText(verify, "sysTool");
  assert.ok(sysTool, "mcode-verify.js defines sysTool()");
  assert.match(sysTool, /if \(!path\.isAbsolute\(p\)\) return null;/);
  assert.match(sysTool, /lstatSync\(p\)\.isFile\(\) \? p : null/);
  assert.doesNotMatch(verify, BARE_SYSTEM_TOOL);
});

test("the escalation block of batch-safety.js is identical in zcode and mmx", () => {
  const block = source => {
    const start = source.indexOf("        escalation = setTimeout(() => {");
    const end = source.indexOf("        }, CLEANUP_MS);", start);
    assert.ok(start >= 0 && end > start, "the escalation block is where it is expected");
    return source.slice(start, end + "        }, CLEANUP_MS);".length);
  };
  const [mmx, zcode] = ["mmx/scripts/batch-safety.js", "zcode/scripts/batch-safety.js"].map(file => block(read(file)));
  assert.equal(mmx, zcode, "the two copies of the escalation drifted apart");
  // The record about the tool is one statement: "started" is written only
  // after the process was created (V2.2.3).
  assert.match(mmx, /force\("taskkill not started"\);[\s\S]*try \{[\s\S]*forceSteps\[pending\] = `taskkill error \$\{diagnosticCode\(error\)\}`;[\s\S]*if \(killer\) \{[\s\S]*forceSteps\[pending\] = "taskkill started; exit not observed";/);
  assert.equal(mmx.indexOf('force("taskkill started; exit not observed")'), -1, "started is never pushed before the process exists");
});

test("the test support files are one copy per suite, byte for byte", () => {
  for (const name of SUPPORT) {
    const copies = SUITES.map(suite => read(path.join(suite, "tests", "support", name)));
    for (const [i, copy] of copies.entries()) assert.ok(copy.length > 0, `${SUITES[i]}/tests/support/${name} exists`);
    assert.equal(new Set(copies).size, 1, `tests/support/${name} differs between the suites; apply the change to all three`);
  }
});

test("teardown.js never reads a failed answer as a fact", () => {
  const teardown = read("mmx/tests/support/teardown.js");
  // Existence: only ESRCH is "gone"; identity: a failed query is not reuse.
  assert.match(teardown, /if \(error\.code === "ESRCH"\) return "gone";/);
  assert.match(teardown, /if \(error\.code === "EPERM" \|\| error\.code === "EACCES"\) return "alive";/);
  assert.match(teardown, /if \(run\.error\) return \{ ok: false, reason: `query \$\{run\.error\.code \|\| "error"\}` \};/);
  assert.match(teardown, /if \(run\.status === 0\) return \{ ok: true, line: run\.stdout \|\| "" \};/);
  assert.match(teardown, /if \(!query\.ok\) return `unverified \(command line \$\{query\.reason\}\); not signalled`;/);
  assert.doesNotMatch(teardown, /return error\.code === "EPERM";/);
});
