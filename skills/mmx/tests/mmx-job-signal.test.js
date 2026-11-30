"use strict";
// Signal delivery contract of the durable supervisor (mmx-job.js). Fake
// children replay what Node's child.kill() really does, so every refusal is
// reproduced deterministically on every platform: a boolean result, an
// 'error' event for EPERM and the like, and false with no event when the
// target is gone. The Windows taskkill branch is exercised natively there.
// Nothing here starts a CLI or touches a provider; the only real processes are
// short-lived Node children this file spawns.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { cleanEnv } = require("./support/env.js");
const { signalBatch, signalPosix, signalWithTaskkill, stopBatch } = require("../scripts/mmx-job.js");

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "mmx-job-signal-"));
after(() => { try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch {} });

const errno = (code, syscall = "kill") => Object.assign(new Error(`${syscall} ${code}`), { code, syscall });
// Node's real kill(): a refusal is emitted as an 'error' event, not thrown.
const emitted = code => function () { this.emit("error", errno(code)); return false; };
const thrown = code => function () { throw errno(code); };
function fakeChild(kill, pid = 4242) {
  const child = new EventEmitter();
  child.pid = pid; child.kill = kill;
  child.unref = () => { child.unrefed = true; };
  return child;
}
const noGroupCall = () => { assert.fail("the batch group must not be signalled"); };

test("POSIX contract: only a true result is an accepted request, and it is not a claim of exit", () => {
  const signals = [];
  const child = fakeChild(function (signal) { signals.push(signal); return true; });
  assert.equal(signalPosix(child, false, noGroupCall), "");
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.equal(child.listenerCount("error"), 0, "the capture listener is removed again");
  // A truthy non-boolean is not the documented result and is not acceptance.
  assert.equal(signalPosix(fakeChild(() => 1), false, noGroupCall), "ESRCH");
});

test("POSIX contract: false with no event means the target was gone, not a delivery", () => {
  assert.equal(signalPosix(fakeChild(() => false), false, noGroupCall), "ESRCH");
});

test("POSIX contract: a refusal emitted as an error event is its errno", () => {
  assert.equal(signalPosix(fakeChild(emitted("EPERM")), false, noGroupCall), "EPERM");
  assert.equal(signalPosix(fakeChild(emitted("EACCES")), false, noGroupCall), "EACCES");
  assert.equal(signalPosix(fakeChild(emitted("EAGAIN")), false, noGroupCall), "EAGAIN");
});

test("POSIX contract: a thrown or unspecific failure is reported, never \"\"", () => {
  assert.equal(signalPosix(fakeChild(thrown("EINVAL")), false, noGroupCall), "EINVAL");
  assert.equal(signalPosix(fakeChild(thrown("ENOSYS")), false, noGroupCall), "ENOSYS");
  assert.equal(signalPosix(fakeChild(function () { this.emit("error", new Error("no code")); return false; }), false, noGroupCall), "error");
  assert.equal(signalPosix(fakeChild(function () { throw new Error("no code"); }), false, noGroupCall), "error");
});

test("POSIX escalation: the owned group is signalled with SIGKILL first", () => {
  const calls = [];
  assert.equal(signalPosix(fakeChild(() => assert.fail("the batch is not signalled once its group is gone")), true,
    (pid, signal) => calls.push([pid, signal])), "");
  assert.deepEqual(calls, [[-4242, "SIGKILL"]]);
});

test("POSIX escalation: ESRCH on the group is reported as 'target did not exist', never as a delivery", () => {
  const child = fakeChild(() => assert.fail("the batch is not signalled once its group is gone"));
  assert.equal(signalPosix(child, true, () => { throw errno("ESRCH"); }), "ESRCH");
});

test("POSIX escalation: a refused group falls back to the batch and reports both outcomes", () => {
  const group = code => () => { throw errno(code); };
  assert.equal(signalPosix(fakeChild(emitted("EPERM")), true, group("EPERM")), "process group EPERM, EPERM");
  assert.equal(signalPosix(fakeChild(() => true), true, group("EPERM")), "process group EPERM");
  assert.equal(signalPosix(fakeChild(() => false), true, group("EACCES")), "process group EACCES, ESRCH");
  assert.equal(signalPosix(fakeChild(thrown("EINVAL")), true, group("EPERM")), "process group EPERM, EINVAL");
});

test("a kill refusal neither becomes a spawn error nor disarms the worker's spawn-error listener", () => {
  // Mirrors worker(): errors whose syscall is 'kill' are not spawn errors.
  let spawnError = null;
  const child = fakeChild(emitted("EPERM"));
  child.once("error", error => { if (error.syscall !== "kill") spawnError = error.code || "error"; });
  child.emit("error", errno("ENOENT", "spawn node"));
  assert.equal(spawnError, "ENOENT");
  assert.equal(signalPosix(child, false, noGroupCall), "EPERM");
  assert.equal(spawnError, "ENOENT", "the refusal is reported by its result, not as a spawn error");
});

test("signalBatch: a child without a pid is never signalled", () => {
  assert.equal(signalBatch(null, false), "no pid");
  assert.equal(signalBatch(undefined, true), "no pid");
  assert.equal(signalBatch({ pid: undefined }, true), "no pid");
  assert.equal(signalBatch({ pid: 0 }, false), "no pid");
});

test("a real process: accepted while alive, and gone once its exit was observed", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
    { stdio: "ignore", env: cleanEnv(), windowsHide: true, shell: false });
  const closed = new Promise(resolve => child.once("close", resolve));
  assert.ok(Number.isSafeInteger(child.pid) && child.pid > 0);
  // The native branch of this platform (taskkill on Windows, SIGTERM elsewhere).
  assert.equal(signalBatch(child, false), "");
  await closed;
  // After the exit was observed Node drops the handle: kill() returns false
  // with no event. That is "the target is gone", never a delivery.
  assert.equal(signalPosix(child, false, noGroupCall), "ESRCH");
});

const win32 = { skip: process.platform !== "win32" && "native Windows taskkill branch" };
// systemTool() resolves taskkill.exe below SystemRoot at call time. Pointing
// SystemRoot at a sandbox exercises the unresolved/unstartable cases without
// touching the real tool; no bare-name fallback may be reached. The sandbox
// stays in place until an async run() has settled.
async function withSystemRoot(root, run) {
  const saved = process.env.SystemRoot;
  process.env.SystemRoot = root;
  try { return await run(); } finally { process.env.SystemRoot = saved; }
}

test("Windows: a root whose exit was observed is never targeted by its number again", win32, async () => {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore", env: cleanEnv(), windowsHide: true, shell: false });
  await new Promise(resolve => child.once("close", resolve));
  // The number may belong to an unrelated process by now (pid reuse): the
  // tool is not even started for it (V2.2.3).
  const calls = [];
  assert.equal(signalBatch(child, false), "root exited; not signalled");
  assert.equal(signalWithTaskkill(child, (...args) => { calls.push(args); return { status: 0 }; }), "root exited; not signalled");
  assert.deepEqual(calls, []);
});

test("Windows: taskkill's own result is read as it is: status 0 is an accepted request, anything else is not", win32, () => {
  const child = fakeChild(() => assert.fail("a fake pid is never signalled"));
  assert.equal(signalWithTaskkill(child, () => ({ status: 0 })), "");
  assert.equal(signalWithTaskkill(child, () => ({ status: 128 })), "taskkill exit 128");
  assert.equal(signalWithTaskkill(child, () => ({ error: errno("ENOENT", "spawn taskkill.exe"), status: null })), "ENOENT");
  assert.equal(signalWithTaskkill(child, () => { throw errno("EACCES", "spawn"); }), "EACCES");
  // A stand-in without the exit properties has not exited.
  assert.notEqual(signalWithTaskkill(child, () => ({ status: 0 })), "root exited; not signalled");
});

test("Windows: an unresolvable taskkill.exe is reported and never falls back to a bare name", win32, async () => {
  const missing = path.join(sandbox, "no-system32");
  fs.mkdirSync(missing, { recursive: true });
  const child = fakeChild(() => assert.fail("a fake pid is never signalled"));
  assert.equal(await withSystemRoot(missing, () => signalBatch(child, false)), "taskkill.exe not found");
  assert.equal(await withSystemRoot(missing, () => signalBatch(child, true)), "taskkill.exe not found");
});

test("Windows: a taskkill.exe that cannot be started is reported by its spawn error code", win32, async () => {
  const root = path.join(sandbox, "broken");
  fs.mkdirSync(path.join(root, "System32"), { recursive: true });
  // A plain text file with the tool's name: CreateProcess refuses it.
  fs.writeFileSync(path.join(root, "System32", "taskkill.exe"), "not an executable\n");
  const child = fakeChild(() => assert.fail("a fake pid is never signalled"));
  const outcome = await withSystemRoot(root, () => signalBatch(child, false));
  assert.match(outcome, /^[A-Z0-9_]+$/, "an errno code only: no message, no path");
  assert.notEqual(outcome, "");
  assert.notEqual(outcome, "taskkill.exe not found");
});

test("stopBatch: a batch that cannot be signalled is reported, never reported as closed, within the unchanged grace",
  { ...win32, timeout: 20000 }, async () => {
  const missing = path.join(sandbox, "no-system32");
  fs.mkdirSync(missing, { recursive: true });
  const child = fakeChild(() => assert.fail("a fake pid is never signalled"));
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => { lines.push(String(chunk)); return true; };
  const began = performance.now();
  try { await withSystemRoot(missing, () => stopBatch(child, () => false)); }
  finally { process.stderr.write = write; }
  // CANCEL_GRACE_MS (5000) then CANCEL_KILL_WAIT_MS (2000) in mmx-job.js:
  // neither shortened nor extended beyond timer slack on a loaded host.
  const elapsed = performance.now() - began;
  assert.ok(elapsed >= 6950, `grace was shortened: ${Math.round(elapsed)} ms`);
  assert.ok(elapsed < 15000, `grace was extended: ${Math.round(elapsed)} ms`);
  assert.equal(lines.join(""), "batch tree signal not delivered: taskkill.exe not found, taskkill.exe not found\n");
  assert.equal(child.unrefed, true, "a batch that did not close is unreferenced, not claimed as exited");
});

test("stopBatch: on Windows an exited root is not targeted again, and the unchanged wait for its close is kept",
  { ...win32, timeout: 20000 }, async () => {
  const missing = path.join(sandbox, "no-system32");
  fs.mkdirSync(missing, { recursive: true });
  const child = fakeChild(() => assert.fail("an exited root is never signalled"));
  child.exitCode = 0; child.signalCode = null;
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => { lines.push(String(chunk)); return true; };
  const began = performance.now();
  try { await withSystemRoot(missing, () => stopBatch(child, () => false)); }
  finally { process.stderr.write = write; }
  // Nothing was attempted, so nothing is "not delivered". The waits are the
  // unchanged CANCEL_GRACE_MS (5000) and CANCEL_KILL_WAIT_MS (2000).
  assert.equal(lines.join(""), "");
  const elapsed = performance.now() - began;
  assert.ok(elapsed >= 6950, `grace was shortened: ${Math.round(elapsed)} ms`);
  assert.ok(elapsed < 15000, `grace was extended: ${Math.round(elapsed)} ms`);
  assert.equal(child.unrefed, true);
});
