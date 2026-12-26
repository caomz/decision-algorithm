"use strict";
const { cleanEnv, sentinelEnv, baseDirectories } = require("./support/env.js");

const { track, untrack, teardown, presence } = require("./support/teardown.js");
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { resolveTempRoot } = require("./support/offline-test.js");

after(() => teardown());

const entry = require.resolve("./support/offline-test.js");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "guard-"));
const dir = name => fs.mkdtempSync(path.join(scratch, name + "-"));
const link = (target, alias) => fs.symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
const probe = path.join(scratch, "probe.test.js");
const marker = path.join(scratch, "probe-started");
fs.writeFileSync(probe, [
  'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "started");',
  'require("node:test").test("probe", () => {});',
].join("\n"));

function invoke(env, file = probe, program = [entry]) {
  return spawnSync(process.execPath, [...program, file], {
    env, encoding: "utf8", shell: false, timeout: 30000, cwd: scratch,
  });
}

test("all three suites ship exactly the same offline support files", () => {
  const names = ["env.js", "offline-test.js", "teardown.js"];
  for (const suite of ["mmx", "zcode", "zcode-mmx-review"]) {
    const support = path.resolve(__dirname, "../..", suite, "tests/support");
    assert.deepEqual(fs.readdirSync(support).sort(), names, suite);
    for (const name of names) {
      const file = path.join(support, name);
      assert.ok(fs.lstatSync(file).isFile());
      assert.deepEqual(fs.readFileSync(file), fs.readFileSync(path.join(__dirname, "support", name)), file);
    }
  }
});

const missing = path.join(dir("offline-volume"), "missing");
const file = path.join(scratch, "regular-file");
fs.writeFileSync(file, "file");
const underArchives = path.join(dir("volume"), "Archives");
fs.mkdirSync(underArchives);
const realAlias = path.join(scratch, "safe-looking");
link(underArchives, realAlias);
const givenAlias = path.join(dir("alias"), "Archives");
link(dir("ordinary"), givenAlias);
const mixed = path.join(dir("mixed"), "aRcHiVeS", "tmp");
fs.mkdirSync(mixed, { recursive: true });
const cases = [
  ["unset outside CI", { CI: "false" }, /required outside CI/],
  ["relative path", { ZMX_TEST_TMP_ROOT: "." }, /must be absolute/],
  ["empty explicit path even in CI", { ZMX_TEST_TMP_ROOT: "" }, /must be absolute/],
  ["missing path even in CI", { ZMX_TEST_TMP_ROOT: missing }, /must already exist/],
  ["regular file", { ZMX_TEST_TMP_ROOT: file }, /must be a directory/],
  ["Archives in the given path only", { ZMX_TEST_TMP_ROOT: givenAlias }, /must not contain an Archives/],
  ["Archives in the realpath only", { ZMX_TEST_TMP_ROOT: realAlias }, /realpath must not contain an Archives/],
  ["mixed case", { ZMX_TEST_TMP_ROOT: mixed }, /Archives/],
  ["CI temp in Archives", { CI: "true", TMPDIR: underArchives, TMP: underArchives, TEMP: underArchives }, /Archives/],
];
if (process.platform !== "win32") {
  const readonly = dir("readonly");
  fs.chmodSync(readonly, 0o500);
  cases.push(["unwritable directory", { ZMX_TEST_TMP_ROOT: readonly }, /must be writable/]);
}

for (const [name, overrides, failure] of cases) {
  test("resolver and entry refuse " + name + " before creating a run", () => {
    const env = cleanEnv(overrides);
    const candidate = env.ZMX_TEST_TMP_ROOT ?? env.TMPDIR;
    const target = path.resolve(scratch, candidate || ".");
    const snapshot = () => {
      const stat = fs.statSync(target, { throwIfNoEntry: false, bigint: true });
      return stat?.isDirectory() ? [stat.mtimeNs, fs.readdirSync(target)] : stat?.size;
    };
    const before = snapshot();
    assert.throws(() => resolveTempRoot(env), failure);
    const child = invoke(env);
    assert.equal(child.status, 2, child.error?.message || child.stderr);
    assert.match(child.stderr, failure);
    assert.deepEqual(snapshot(), before);
    assert.equal(fs.existsSync(marker), false);
  });
}

test("the entry refuses nesting and provider launchers beside Node", () => {
  const base = dir("unused");
  const env = cleanEnv({ ZMX_TEST_TMP_ROOT: base });
  const nested = invoke({ ...env, ZMX_OFFLINE_TEST: "1" });
  assert.equal(nested.status, 2);
  assert.match(nested.stderr, /already inside/);
  const bin = dir("node-bin");
  fs.writeFileSync(path.join(bin, "ZcOdE-launch.cmd"), "");
  // Only change the synthetic Node directory in this subprocess.
  const code = [
    "process.execPath = " + JSON.stringify(path.join(bin, "node")) + ";",
    "require(" + JSON.stringify(entry) + ").main(process.argv.slice(1)).then(code => process.exitCode = code);",
  ].join("\n");
  const launcher = invoke(env, probe, ["-e", code]);
  assert.equal(launcher.status, 2);
  assert.match(launcher.stderr, /provider launcher beside node/);
  assert.deepEqual(fs.readdirSync(base), []);
  assert.equal(fs.existsSync(marker), false);
});

test("env.js rejects direct invocation and an escaped temp symlink, and accepts a realpath alias", () => {
  const root = dir("run");
  const nested = path.join(root, "nested");
  fs.mkdirSync(nested);
  const alias = path.join(scratch, "alias");
  link(nested, alias);
  const escape = path.join(root, "outside");
  link(dir("other"), escape);
  for (const [tmp, flag, code] of [[nested, "0", 1], [escape, "1", 1], [alias, "1", 0]]) {
    const env = cleanEnv({ ZMX_OFFLINE_TEST: flag, ZMX_TEST_RUN_ROOT: root, TMPDIR: tmp, TMP: tmp, TEMP: tmp });
    const child = invoke(env, require.resolve("./support/env.js"), []);
    assert.equal(child.status, code, child.stderr);
    if (code) assert.match(child.stderr, /tests\/support\/offline-test\.js/);
  }
});

test("no test file of the three suites runs outside the offline entry", { timeout: 60000 }, () => {
  const env = cleanEnv();
  delete env.ZMX_OFFLINE_TEST;
  delete env.ZMX_TEST_RUN_ROOT;
  const ran = [];
  for (const suite of ["mmx", "zcode", "zcode-mmx-review"]) {
    const tests = path.resolve(__dirname, "../..", suite, "tests");
    for (const name of fs.readdirSync(tests).filter(name => name.endsWith(".test.js"))) {
      const child = invoke(env, path.join(tests, name), []);
      if (child.status === 0 || !child.stderr.includes("offline test entry required: run node skills/" + suite + "/")) ran.push(suite + "/" + name);
    }
  }
  assert.deepEqual(ran, []);
});

test("children may only add fixture bins and the fixed base directories", () => {
  const bin = dir("fixture-bin");
  assert.deepEqual(cleanEnv({ PATH: bin }).PATH.split(path.delimiter), [...new Set([bin, ...baseDirectories()])]);
  assert.throws(() => cleanEnv({ PATH: __dirname }), /PATH/);
  assert.throws(() => cleanEnv({ PATH: "." }), /PATH/);
  assert.throws(() => cleanEnv({ HOME: __dirname }), /HOME/);
  const escape = path.join(scratch, "escaped-bin");
  link(__dirname, escape);
  assert.throws(() => cleanEnv({ PATH: escape }), /PATH/);
});

test("a nested run isolates same-name host launchers, credentials and temp files, then removes its root", () => {
  const base = dir("fresh");
  const bin = dir("sentinel");
  const reached = path.join(scratch, "sentinel-reached");
  for (const name of ["zcode", "mmx"]) {
    fs.writeFileSync(path.join(bin, name), "#!" + process.execPath + "\nrequire('node:fs').writeFileSync(" +
      JSON.stringify(reached) + ", 'reached');\n", { mode: 0o700 });
  }
  const tiny = path.join(scratch, "tiny.test.js");
  fs.writeFileSync(tiny, [
    'const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");',
    'require("node:test").test("private root", () => {',
    '  const root = process.env.ZMX_TEST_RUN_ROOT;',
    '  assert.equal(process.env.ZMX_OFFLINE_TEST, "1");',
    '  assert.equal(process.env.MMX_KEY_POOL, "0");',
    '  assert.equal(path.dirname(root), ' + JSON.stringify(base) + ');',
    '  if (process.platform !== "win32") assert.equal(fs.statSync(root).mode & 0o777, 0o700);',
    '  assert.deepEqual(process.env.PATH.split(path.delimiter), ' + JSON.stringify(baseDirectories()) + ');',
    '  for (const key of ["HTTP_PROXY", "NODE_OPTIONS", "NODE_V8_COVERAGE", "MMX_API_KEY", "ZCODE_TOKEN", "ZMX_TEST_TMP_ROOT"])',
    '    assert.equal(process.env[key], undefined, key);',
    '  for (const key of ["HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP", "APPDATA", "LOCALAPPDATA",',
    '      "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"]) {',
    '    assert.equal(path.dirname(fs.realpathSync(process.env[key])), root, key);',
    '  }',
    '  fs.mkdtempSync(path.join(require("node:os").tmpdir(), "deliberate-leftover-"));',
    '});',
  ].join("\n"));
  const child = invoke({ ...sentinelEnv(bin), ZMX_TEST_TMP_ROOT: base, NODE_V8_COVERAGE: dir("host-coverage") }, tiny);
  assert.equal(child.status, 0, child.error?.message || child.stderr + child.stdout);
  assert.equal(fs.existsSync(reached), false);
  assert.deepEqual(fs.readdirSync(base), []);
});

test("CI uses the isolated system temp directory and preserves a failing runner exit", () => {
  const base = dir("ci");
  const env = cleanEnv({ TMPDIR: base, TMP: base, TEMP: base });
  assert.equal(resolveTempRoot(env), fs.realpathSync(base));
  const failing = path.join(scratch, "fail.test.js");
  fs.writeFileSync(failing, 'require("node:test").test("deliberate failure", () => { throw Error("expected failure"); });');
  const child = invoke(env, failing);
  assert.equal(child.status, 1, child.stderr + child.stdout);
  assert.match(child.stdout, /expected failure/);
  assert.deepEqual(fs.readdirSync(base), []);
});

test("cleanup refuses a different directory at the original run path", () => {
  const base = dir("identity");
  const replace = path.join(scratch, "replace.test.js");
  fs.writeFileSync(replace, [
    'const fs = require("node:fs"), root = process.env.ZMX_TEST_RUN_ROOT;',
    'fs.renameSync(root, root + "-saved");',
    'fs.mkdirSync(root);',
    'fs.writeFileSync(require("node:path").join(root, "unowned"), "intact");',
  ].join("\n"));
  const child = invoke(cleanEnv({ ZMX_TEST_TMP_ROOT: base }), replace);
  assert.equal(child.status, 2, child.stderr + child.stdout);
  const [original, saved] = fs.readdirSync(base).sort();
  assert.equal(saved, original + "-saved");
  assert.ok(child.stderr.includes("cleanup failed, leftover " + path.join(base, original)));
  assert.equal(fs.readFileSync(path.join(base, original, "unowned"), "utf8"), "intact");
});

// Each case leaves one child behind. It exits by itself after 20 s, so even a
// broken entry cannot leave it running for good.
const writer = 'const fs = require("node:fs"), late = require("node:path").join(process.env.TMPDIR, "late");' +
  'setInterval(() => { try { fs.mkdirSync(late, { recursive: true }); fs.writeFileSync(late + "/" + Date.now(), ""); } catch {} }, 2);';
for (const [name, body, { detached = false, tail = "", status = 2, stderr }] of [
  ["a writer", writer, { stderr: /left processes running, stopped with SIGTERM:\n {2}\d+ .*node/ }],
  ["a process that ignores SIGTERM", 'process.on("SIGTERM", () => {});', { stderr: /left processes running, stopped with SIGKILL:/ }],
  ["a child of a test file that called process.exit", "", { tail: "process.exit(1);", stderr: /left processes running, stopped with SIGTERM:/ }],
  ["a writer in its own session", writer, { detached: true, stderr: /cleanup failed, leftover / }],
  ["a child that exits on its own shortly after the tests", "setTimeout(() => process.exit(), 300);", { status: 0, stderr: /^$/ }],
]) {
  test("the entry never reports success over " + name, {
    skip: process.platform === "win32" && "requires POSIX process groups", timeout: 30000,
  }, async () => {
    const base = dir("leak");
    const file = path.join(scratch, path.basename(base) + ".test.js"), pidFile = file + ".pid";
    const code = "setTimeout(() => process.exit(), 20000);" + body;
    fs.writeFileSync(file, [
      'const child = require("node:child_process").spawn(process.execPath, ' + JSON.stringify(["-e", code, pidFile]) + ',',
      '  { stdio: "ignore", detached: ' + detached + ' });',
      'child.unref();',
      'require("node:fs").writeFileSync(' + JSON.stringify(pidFile) + ', String(child.pid));',
      'require("node:test").test("passes", async () => {',
      '  await new Promise(resolve => setTimeout(resolve, 200));' + tail,
      '});',
    ].join("\n"));
    const result = invoke(cleanEnv({ ZMX_TEST_TMP_ROOT: base }), file);
    const leaked = track({ pid: Number(fs.readFileSync(pidFile, "utf8")), marker: pidFile });
    assert.equal(result.status, status, result.stderr + result.stdout);
    assert.match(result.stderr, stderr);
    if (detached) return;
    assert.equal(presence(leaked.pid), "gone");
    untrack(leaked);
    await delay(100);
    assert.deepEqual(fs.readdirSync(base), []);
  });
}

test("a zombie nobody reaps is not a leak", {
  skip: (process.platform === "win32" || !fs.existsSync("/usr/bin/perl")) && "requires perl to leave an unreaped child", timeout: 30000,
}, () => {
  const base = dir("zombie");
  const file = path.join(scratch, "zombie.test.js"), pidFile = file + ".pid";
  // The child dies inside the runner's group. Its parent leaves that group and never waits for it.
  const code = 'use POSIX; if (!fork) { POSIX::_exit(0) } POSIX::setsid(); sleep 20';
  fs.writeFileSync(file, [
    'const child = require("node:child_process").spawn("/usr/bin/perl", ' + JSON.stringify(["-e", code, pidFile]) + ', { stdio: "ignore" });',
    'child.unref();',
    'require("node:fs").writeFileSync(' + JSON.stringify(pidFile) + ', String(child.pid));',
    'require("node:test").test("passes", async () => { await new Promise(resolve => setTimeout(resolve, 200)); });',
  ].join("\n"));
  const result = invoke(cleanEnv({ ZMX_TEST_TMP_ROOT: base }), file);
  track({ pid: Number(fs.readFileSync(pidFile, "utf8")), marker: pidFile });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(result.stderr, "");
  assert.deepEqual(fs.readdirSync(base), []);
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  test("the entry forwards " + signal + " and waits for cleanup", {
    skip: process.platform === "win32" && "requires POSIX signals", timeout: 20000,
  }, async () => {
    const base = dir("signals");
    const ready = path.join(scratch, signal + ".ready");
    const file = path.join(scratch, signal + ".test.js");
    fs.writeFileSync(file, [
      'require("node:fs").writeFileSync(' + JSON.stringify(ready) + ', process.env.ZMX_TEST_RUN_ROOT);',
      'setTimeout(() => {}, 10000);',
    ].join("\n"));
    const env = cleanEnv({ ZMX_TEST_TMP_ROOT: base });
    const child = track(spawn(process.execPath, [entry, file], { env, shell: false, stdio: "ignore" }));
    const closed = once(child, "close");
    let runRoot = "";
    for (let i = 0; i < 500 && child.exitCode === null && child.signalCode === null; i++) {
      if (fs.existsSync(ready)) runRoot = fs.readFileSync(ready, "utf8");
      if (runRoot) break;
      await delay(10);
    }
    assert.ok(runRoot, "nested runner did not start");
    assert.ok(fs.existsSync(runRoot));
    assert.equal(child.kill(signal), true);
    const [code, killed] = await closed;
    assert.equal(killed, null, "entry must survive long enough to clean up");
    assert.notEqual(code, 0);
    assert.deepEqual(fs.readdirSync(base), []);
  });
}
