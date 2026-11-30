"use strict";
// Unit tests of the shared teardown helper (tests/support/teardown.js; one
// byte-identical copy per suite, locked by the zcode-mmx-review suite).
// V2.2.3: existence and identity are never guessed. The probes are replaced
// in-process for the refusal cases; real, short-lived Node children cover the
// real query and signal paths. Nothing here starts a CLI.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const { cleanEnv } = require("./support/env.js");
const { track, untrack, stop, teardown, presence, commandLine } = require("./support/teardown.js");

after(() => teardown());

const errno = code => Object.assign(new Error(code), { code });
const refuse = code => () => { throw errno(code); };
const answered = line => () => ({ status: 0, stdout: line });
const failedQuery = code => () => ({ error: errno(code), status: null });

// Replace the pid probe and the command-line query for one case. Every
// signal other than the existence probe (0) is recorded.
async function withProbes({ kill, query }, run) {
  const real = { kill: process.kill, spawnSync: childProcess.spawnSync, readFileSync: fs.readFileSync };
  const sent = [];
  if (kill) {
    process.kill = (pid, signal) => { if (signal !== 0) sent.push([pid, signal]); return kill(pid, signal); };
    // A stubbed "alive" also has a readable /proc entry on Linux.
    if (process.platform === "linux") {
      fs.readFileSync = (file, ...rest) => String(file).startsWith("/proc/") ? "1 (stub) S 0 0\n" : real.readFileSync(file, ...rest);
    }
  }
  if (query) childProcess.spawnSync = (file, args, options) => query(file, args, options);
  try { return await run(sent); }
  finally {
    process.kill = real.kill; childProcess.spawnSync = real.spawnSync; fs.readFileSync = real.readFileSync;
  }
}

test("presence: only ESRCH is gone, refusals are alive, anything else is unknown", async () => {
  assert.equal(await withProbes({ kill: refuse("ESRCH") }, () => presence(4242)), "gone");
  assert.equal(await withProbes({ kill: refuse("EPERM") }, () => presence(4242)), "alive");
  assert.equal(await withProbes({ kill: refuse("EACCES") }, () => presence(4242)), "alive");
  for (const code of ["EINVAL", "EAGAIN", "ENOSYS", "UNKNOWN"]) {
    assert.equal(await withProbes({ kill: refuse(code) }, () => presence(4242)), `unknown ${code}`);
  }
  assert.equal(await withProbes({ kill: () => true }, () => presence(process.pid)), "alive");
});

test("commandLine: an answer is an answer, and a failed query is reported as failed", async () => {
  assert.deepEqual(await withProbes({ query: answered("node fixture.js --teardown-marker\n") }, () => commandLine(4242)),
    { ok: true, line: "node fixture.js --teardown-marker\n" });
  assert.deepEqual(await withProbes({ query: answered("") }, () => commandLine(4242)), { ok: true, line: "" },
    "no such process answers with an empty line");
  assert.deepEqual(await withProbes({ query: failedQuery("ETIMEDOUT") }, () => commandLine(4242)), { ok: false, reason: "query ETIMEDOUT" });
  let calls = 0;
  assert.deepEqual(await withProbes({ query: () => { calls++; return { status: 1 }; } }, () => commandLine(4242)),
    { ok: false, reason: "query exit 1" });
  assert.equal(calls, 2, "one retry, then the failure is reported");
});

test("stop: a recorded pid whose command line cannot be queried is neither signalled nor reported as exited", async () => {
  const outcome = await withProbes({ kill: () => true, query: failedQuery("ETIMEDOUT") }, async sent => {
    const result = await stop({ pid: 4242, marker: "teardown-unit-marker" });
    assert.deepEqual(sent, [], "no signal was sent");
    return result;
  });
  assert.equal(outcome, "unverified (command line query ETIMEDOUT); not signalled");
});

test("stop: an unknown existence answer is not read as exited", async () => {
  const outcome = await withProbes({ kill: refuse("EINVAL"), query: answered("whatever") }, async sent => {
    const result = await stop({ pid: 4242, marker: "teardown-unit-marker" });
    assert.deepEqual(sent, []);
    return result;
  });
  assert.equal(outcome, "unverified (unknown EINVAL); not signalled");
});

test("stop: a refused existence probe means alive, and the identity decides", async () => {
  const outcome = await withProbes({ kill: refuse("EPERM"), query: answered("node other.js\n") }, async sent => {
    const result = await stop({ pid: 4242, marker: "teardown-unit-marker" });
    assert.deepEqual(sent, [], "a pid that is not ours is never signalled");
    return result;
  });
  assert.equal(outcome, 'pid reused; the recorded process exited (cmdline="node other.js\\n")');
});

test("stop: ESRCH is the only proof that a recorded pid is gone", async () => {
  assert.equal(await withProbes({ kill: refuse("ESRCH"), query: () => assert.fail("a gone pid is not queried") },
    () => stop({ pid: 4242, marker: "teardown-unit-marker" })), "exited");
});

test("stop: a ChildProcess whose exit was observed is not touched", async () => {
  const outcome = await withProbes({ kill: () => assert.fail("no numeric pid is probed"), query: () => assert.fail("no query") },
    () => stop({ pid: 4242, exitCode: 0, signalCode: null, kill() { assert.fail("an exited child is not signalled"); } }));
  assert.equal(outcome, "exited");
});

test("stop: a live recorded pid that ignores SIGTERM is escalated to SIGKILL and then exits", { timeout: 15000 }, async () => {
  const outcome = await withProbes({ kill: (pid, signal) => {
    if (signal === 0) return true;
    if (signal === "SIGKILL") throw errno("ESRCH");
    return true;
  }, query: answered("node fixture.js --teardown-unit-marker\n") }, async sent => {
    const result = await stop({ pid: 4242, marker: "teardown-unit-marker" });
    assert.deepEqual(sent, [[4242, "SIGTERM"], [4242, "SIGKILL"]]);
    return result;
  });
  assert.equal(outcome, "exited");
});

test("teardown: an unverifiable pid fails the run by name", async () => {
  const target = { pid: 4242, marker: "teardown-unit-marker" };
  track(target);
  try {
    await assert.rejects(withProbes({ kill: () => true, query: failedQuery("EACCES") }, () => teardown()),
      /not confirmed exited: pid 4242: unverified \(command line query EACCES\); not signalled/);
  } finally { untrack(target); }
});

test("teardown: a real owned process is identified by its command line, stopped and confirmed gone", { timeout: 30000 }, async () => {
  const child = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--teardown-real-marker"],
    { stdio: "ignore", env: cleanEnv(), windowsHide: true, shell: false });
  const closed = new Promise(resolve => child.once("close", resolve));
  track({ pid: child.pid, marker: "--teardown-real-marker" });
  // The recorded target holds no handle in the helper, so the close that
  // releases the number is awaited beside the teardown.
  await Promise.all([teardown(), closed]);
  assert.notEqual(child.exitCode === null && child.signalCode === null, true);
});

test("teardown: a reaped real pid is gone", async () => {
  const child = childProcess.spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore", env: cleanEnv(), windowsHide: true, shell: false });
  await new Promise(resolve => child.once("close", resolve));
  track({ pid: child.pid, marker: "--teardown-real-marker" });
  await teardown();
});
