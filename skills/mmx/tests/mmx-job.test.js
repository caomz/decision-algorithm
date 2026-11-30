"use strict";
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { cleanEnv } = require("./support/env.js");
const { start, submit, status, waitForJob, cancel, verify, batchFacts, ADMISSION } = require("../scripts/mmx-job.js");

const script = path.resolve(__dirname, "../scripts/mmx-job.js");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "mmx-durable-v21-"));
after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} });
let seq = 0;
function setup(text = "SYNTHETIC REQUEST A\n") {
  const dir = path.join(root, String(++seq)); fs.mkdirSync(dir, { mode: 0o700 });
  const prompt = path.join(dir, "source.txt"); fs.writeFileSync(prompt, text);
  const options = ["--backend", "fixture", "--prompt-file", prompt, "--slot-root", path.join(dir, "slots")];
  return { dir, prompt, options };
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// How long a test waits for the durable worker to reach a state. It is the
// test's patience, not a property under test: every until() returns the
// moment its condition holds, so passing runs are not slowed, and no
// assertion is weakened by a larger bound. The original 6 s bound was
// exceeded on a loaded host (five F02 cases at once) and even 15 s was
// exceeded when the whole cross-review suite ran concurrently. The cause of
// those exceedances was never isolated: slow per-record fsync on Windows and
// a real-time scanner walking the same files were suspected, not measured
// separately. 30 s is ~10x the unloaded duration and ~3x the observed loaded
// duration. Timeouts that ARE under test (slot waits, fixture delays,
// supervisor deadlines) are separate production-side values.
const FIXTURE_DEADLINE_MS = 30000;
async function until(predicate, maxMs = FIXTURE_DEADLINE_MS) {
  const stop = performance.now() + maxMs;
  while (performance.now() < stop) {
    const value = predicate(); if (value) return value; await pause(20);
  }
  throw new Error("fixture deadline exceeded");
}
async function finished(job) { return until(() => { const r = status(job); return r.status === "finished" && r; }); }
function cli(args, env = cleanEnv()) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 10000, env });
}
function cliAsync(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"], env: cleanEnv() });
    let stdout = "", stderr = "";
    child.stdout.on("data", c => { stdout += c; }); child.stderr.on("data", c => { stderr += c; });
    child.on("error", reject); child.on("close", code => resolve({ code, stdout, stderr }));
  });
}
function read(job, file) { return JSON.parse(fs.readFileSync(path.join(job, file), "utf8")); }
function fp(file) { const b = fs.readFileSync(file); return { bytes: b.length, sha256: createHash("sha256").update(b).digest("hex") }; }
function fixtureEvent(job, event) { return read(job, "receipt.json.shards/000.input/" + event + ".json"); }
// A record is not published by its existence. started.json is linked
// atomically by the worker; fixture-start.json is written in place and can be
// observed empty or partial. Returns the parsed record once it parses and
// passes `valid`, or null while it is not published yet.
function publishedJson(file, valid = () => true) {
  let bytes;
  try { bytes = fs.readFileSync(file); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  let value;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { return null; }
  return valid(value) ? value : null;
}
const isPid = pid => Number.isSafeInteger(pid) && pid > 0;
async function awaitRecord(file, valid) {
  return until(() => publishedJson(file, valid));
}
// The batch has started once both of its records are published and complete:
// the worker's started.json and the fixture's own fixture-start.json, each
// with the fields the tests bind to. Same bounded wait as every other state.
async function awaitBatchStart(job) {
  const started = await awaitRecord(path.join(job, "started.json"), s => s.batch_spawn_requested === true && isPid(s.batch_pid));
  const event = await awaitRecord(path.join(job, "receipt.json.shards/000.input/fixture-start.json"),
    e => isPid(e.pid) && Number.isSafeInteger(e.started_ms));
  return { started, event, observed_ms: Date.now() };
}
// Existence of a recorded pid. Only ESRCH proves that it no longer exists
// (verified on this platform by the pid probe test below: a reaped child
// answers kill(pid, 0) with ESRCH). EPERM/EACCES mean the pid exists but
// cannot be signalled, so it stays "alive or uncertain"; any other result is
// an error and never reads as gone. Recorded pids are probed with signal 0
// only: a test never terminates a pid it did not spawn.
function pidState(pid, kill = process.kill) {
  assert.ok(isPid(pid), `recorded pid must be a positive integer, got ${pid}`);
  try { kill(pid, 0); return "alive"; }
  catch (error) {
    if (error.code === "ESRCH") return "gone";
    if (error.code === "EPERM" || error.code === "EACCES") return "alive";
    throw new Error(`pid ${pid}: existence unknown (${error.code})`);
  }
}

test("durable admission is disabled by default and rejects real before input/output access", () => {
  assert.equal(ADMISSION.default_enabled, false);
  const dir = path.join(root, "must-not-create");
  for (const backend of [[], ["--backend", "real"]]) {
    assert.throws(() => start(dir, [...backend, "--prompt-file", "/absent"]), /disabled/);
    assert.equal(fs.existsSync(dir), false);
  }
  const r = cli(["submit", dir, "key", "--backend", "real", "--prompt-file", "/absent"]);
  assert.equal(r.status, 2); assert.equal(fs.existsSync(dir), false);
});

test("snapshots bind the material, retained 600/630/650 defaults and ignored stdin", async () => {
  const c = setup(); const job = start(path.join(c.dir, "job"), c.options).job_dir;
  fs.writeFileSync(c.prompt, "CHANGED SOURCE\n");
  const result = await finished(job);
  assert.equal(result.execution.exit_code, 0); assert.equal(result.receipt.transport_gate, "PASS");
  assert.equal(result.receipt.review_gate, "NOT_EVALUATED");
  assert.equal(result.receipt.batch.concurrency, 1); assert.equal(result.receipt.batch.retried, 0);
  assert.equal(result.receipt.batch.supervisor_timeout_ms, 650000);
  const request = read(job, "request.json"); const profile = read(job, "input/profile.json");
  assert.equal(profile.request_timeout_seconds, 600); assert.equal(profile.wrapper_timeout_seconds, 630);
  assert.equal(fs.readFileSync(request.prompts[0].file, "utf8"), "SYNTHETIC REQUEST A\n");
  assert.equal(result.receipt.shards[0].fixture_stdin_ended, true);
  assert.equal(verify(job).integrity, "match");
  if (process.platform !== "win32") await until(() => status(job).execution?.slot_released === true);
  else assert.equal(result.execution.slot_released, false);
});

test("repeated deterministic submission returns the same job without a new launch", async () => {
  const c = setup(); const jobs = path.join(c.dir, "jobs");
  const first = submit(jobs, "revision-a-review-1", c.options);
  await finished(first.job_dir);
  const launch = fs.readFileSync(path.join(first.job_dir, "launch.json"), "utf8");
  const next = submit(jobs, "revision-a-review-1", c.options);
  assert.equal(next.job_dir, first.job_dir); assert.equal(next.reused, true); assert.equal(next.automatic_replay, false);
  assert.equal(fs.readdirSync(jobs).length, 1);
  assert.equal(fs.readFileSync(path.join(first.job_dir, "launch.json"), "utf8"), launch);
  assert.equal(cli(["worker", first.job_dir]).status, 2);
  assert.equal(verify(first.job_dir).integrity, "match");
});

test("same idempotency key rejects different material and preserves the old result", async () => {
  const c = setup(); const jobs = path.join(c.dir, "jobs");
  const job = submit(jobs, "key-a", c.options).job_dir; await finished(job);
  const receipt = fs.readFileSync(path.join(job, "receipt.json"), "utf8");
  fs.writeFileSync(c.prompt, "SYNTHETIC REQUEST B\n");
  assert.throws(() => submit(jobs, "key-a", c.options), /idempotency conflict/);
  assert.equal(fs.readFileSync(path.join(job, "receipt.json"), "utf8"), receipt);
  assert.equal(verify(job).integrity, "match");
});

test("concurrent independent submitters reserve one job and one worker", async () => {
  const c = setup(); const args = ["submit", path.join(c.dir, "jobs"), "same-key", ...c.options];
  const results = await Promise.all([cliAsync(args), cliAsync(args), cliAsync(args)]);
  for (const r of results) assert.equal(r.code, 0, r.stderr + r.stdout);
  const responses = results.map(r => JSON.parse(r.stdout));
  assert.equal(new Set(responses.map(r => r.job_dir)).size, 1);
  assert.equal(responses.filter(r => r.reused === false).length, 1);
  const job = responses[0].job_dir; await finished(job);
  assert.equal(fs.existsSync(path.join(job, "worker.lock")), true);
  assert.equal(fs.readdirSync(path.join(job, "receipt.json.shards")).filter(f => f.endsWith(".started.json")).length, 1);
});

test("host wait timeout neither cancels nor resubmits a persistent job", async () => {
  const c = setup(); const opts = [...c.options, "--fixture-delay-ms", "500"];
  const jobs = path.join(c.dir, "jobs"); const job = submit(jobs, "long-review", opts).job_dir;
  const timed = await waitForJob(job, 5);
  assert.equal(timed.host_wait_timed_out, true);
  assert.equal(timed.wait_policy, "query_only_no_cancel_no_resubmit");
  assert.equal(fs.existsSync(path.join(job, "cancel.request")), false);
  const same = submit(jobs, "long-review", opts); assert.equal(same.job_dir, job); assert.equal(same.reused, true);
  assert.equal((await finished(job)).execution.reason, "child_exit");
  const query = cli(["wait", job, "--wait-ms", "0"]);
  assert.equal(JSON.parse(query.stdout).host_wait_timed_out, false);
});

test("host submitter exits while detached worker completes and a new session queries it", async () => {
  const c = setup(); const r = await cliAsync(["start", path.join(c.dir, "job"), ...c.options, "--fixture-delay-ms", "400"]);
  assert.equal(r.code, 0, r.stderr); const job = JSON.parse(r.stdout).job_dir;
  assert.equal(fs.existsSync(path.join(job, "completion.json")), false);
  await finished(job);
  const query = cli(["resume", job]); assert.equal(query.status, 0);
  assert.equal(JSON.parse(query.stdout).resume_policy, "inspect_only_no_automatic_replay");
});

test("two jobs in different directories share one cross-session slot", { skip: process.platform === "win32" }, async () => {
  const c = setup(); const opts = [...c.options, "--fixture-delay-ms", "300"];
  const a = start(path.join(c.dir, "first"), opts).job_dir;
  await awaitBatchStart(a);
  const b = start(path.join(c.dir, "second"), opts).job_dir;
  await Promise.all([finished(a), finished(b)]);
  assert.ok(fixtureEvent(b, "fixture-start").started_ms >= fixtureEvent(a, "fixture-end").ended_ms);
  await until(() => status(a).execution?.slot_released === true && status(b).execution?.slot_released === true);
});

test("UNKNOWN partial archive never starts again and resume is inspection only", async () => {
  const c = setup(); const job = start(path.join(c.dir, "job"), c.options).job_dir; await finished(job);
  fs.unlinkSync(path.join(job, "completion.json"));
  const old = fs.readFileSync(path.join(job, "execution.json"), "utf8");
  assert.equal(status(job).status, "unknown"); assert.equal(verify(job).integrity, "incomplete");
  assert.equal(start(job, c.options).reused, true);
  assert.equal(cli(["worker", job]).status, 2);
  assert.equal(JSON.parse(cli(["resume", job]).stdout).status, "unknown");
  assert.equal(fs.readFileSync(path.join(job, "execution.json"), "utf8"), old);
});

test("missing or corrupt records never authorize an automatic replay", () => {
  const c = setup(); const job = path.join(c.dir, "partial"); fs.mkdirSync(job);
  fs.writeFileSync(path.join(job, "request.json"), "incomplete");
  const r = start(job, c.options); assert.equal(r.status, "unknown"); assert.equal(r.reused, true);
  assert.equal(fs.existsSync(path.join(job, "launch.json")), false);
  assert.equal(verify(job).integrity, "corrupt");
});

test("material, receipt and execution tampering return UNKNOWN without repair", async () => {
  for (const name of ["input/shard-0.txt", "receipt.json", "execution.json"]) {
    const c = setup(); const job = start(path.join(c.dir, "job"), c.options).job_dir; await finished(job);
    fs.appendFileSync(path.join(job, name), "changed");
    assert.equal(verify(job).integrity, "corrupt", name); assert.equal(status(job).status, "unknown", name);
    assert.equal(start(job, c.options).reused, true); assert.equal(cli(["worker", job]).status, 2);
  }
});

test("rehashing a swapped result cannot mix material versions", async () => {
  const c = setup(); const job = start(path.join(c.dir, "job"), c.options).job_dir; await finished(job);
  // Windows has no proven group-disappearance check, so a finished job there
  // keeps its slot and never writes a release record.
  if (process.platform !== "win32") {
    await until(() => fs.existsSync(path.join(job, "slot-release.json")));
    fs.unlinkSync(path.join(job, "slot-release.json"));
  }
  const receipt = read(job, "receipt.json"); receipt.shards[0].material_sha256 = "f".repeat(64);
  fs.writeFileSync(path.join(job, "receipt.json"), JSON.stringify(receipt));
  const execution = read(job, "execution.json"); execution.outputs["receipt.json"] = fp(path.join(job, "receipt.json"));
  fs.writeFileSync(path.join(job, "execution.json"), JSON.stringify(execution));
  const completion = read(job, "completion.json"); completion.execution = fp(path.join(job, "execution.json"));
  fs.writeFileSync(path.join(job, "completion.json"), JSON.stringify(completion));
  const confirmed = read(job, "completion-confirmed.json"); confirmed.completion = fp(path.join(job, "completion.json"));
  fs.writeFileSync(path.join(job, "completion-confirmed.json"), JSON.stringify(confirmed));
  assert.equal(verify(job).integrity, "corrupt"); assert.equal(status(job).status, "unknown");
});

test("input directory symlinks are refused during inspection", { skip: process.platform === "win32" }, async () => {
  const c = setup(); const job = start(path.join(c.dir, "job"), c.options).job_dir; await finished(job);
  const outside = path.join(c.dir, "moved"); fs.renameSync(path.join(job, "input"), outside);
  fs.symlinkSync(outside, path.join(job, "input"), "dir");
  assert.equal(verify(job).integrity, "corrupt"); assert.equal(status(job).status, "unknown");
});

test("caller environment cannot substitute a provider wrapper or inject Node preload", async () => {
  const c = setup(); const canary = path.join(c.dir, "must-not-run.cjs"); const marker = path.join(c.dir, "bad");
  fs.writeFileSync(canary, `require('node:fs').writeFileSync(${JSON.stringify(marker)},'BAD');`);
  // Set overrides after loading this module, so the host process itself does not
  // run a preload. Only a child inheriting it would create the canary.
  const keys = ["MMX_BATCH_WRAPPER", "NODE_OPTIONS", "MINIMAX_API_KEY", "MINIMAX_BASE_URL", "HTTPS_PROXY"];
  const old = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  let job;
  try {
    process.env.MMX_BATCH_WRAPPER = canary; process.env.NODE_OPTIONS = "--require " + canary;
    process.env.MINIMAX_API_KEY = "synthetic-credential"; process.env.MINIMAX_BASE_URL = "http://invalid.example";
    process.env.HTTPS_PROXY = "http://invalid.example";
    job = start(path.join(c.dir, "job"), c.options).job_dir;
  } finally { for (const k of keys) if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; }
  assert.equal((await finished(job)).receipt.gate, "PASS"); assert.equal(fs.existsSync(marker), false);
});

test("cancel while queued preserves the other owner and never starts the batch", async () => {
  const c = setup(); const slotRoot = path.join(c.dir, "slots");
  const owner = await require("../scripts/mmx-provider-slot.js").acquireMmxSlot({ root: slotRoot });
  const job = start(path.join(c.dir, "job"), c.options).job_dir;
  await until(() => fs.existsSync(path.join(job, "worker.lock")));
  assert.equal(cancel(job).status, "cancel_requested");
  const r = await finished(job); assert.equal(r.execution.batch_started, false); assert.equal(r.execution.reason, "cancelled");
  assert.equal(r.execution.batch_spawn_requested, false, "nothing was asked to start"); assert.equal(r.execution.signal_delivery, null);
  assert.equal(fs.existsSync(owner.path), true); owner.release();
  assert.equal(fs.existsSync(path.join(job, "receipt.json")), false);
});

test("cancel after the batch started observes the batch exit and keeps the slot held", async () => {
  const c = setup(); const slotRoot = path.join(c.dir, "slots");
  const options = [...c.options, "--fixture-delay-ms", "15000"];
  const job = start(path.join(c.dir, "job"), options).job_dir;
  const launchBefore = fs.readFileSync(path.join(job, "launch.json"));
  // Both records are published and complete, and both processes exist,
  // all before the cancel is requested.
  const { started, event, observed_ms } = await awaitBatchStart(job);
  const batchPid = started.batch_pid, fixturePid = event.pid;
  assert.equal(pidState(batchPid), "alive"); assert.equal(pidState(fixturePid), "alive");
  const cancelledAt = Date.now();
  assert.ok(observed_ms >= event.started_ms && cancelledAt >= observed_ms, "the cancel follows the batch start");
  assert.equal(cancel(job).status, "cancel_requested");
  const r = await finished(job);
  assert.equal(r.execution.reason, "cancelled"); assert.equal(r.execution.batch_exit_observed, true);
  assert.equal(r.execution.termination_confirmed, false); assert.equal(r.execution.slot_released, false);
  assert.equal(r.execution.slot_release_eligible, false);
  assert.equal(r.execution.batch_spawn_requested, true); assert.equal(r.execution.batch_started, true);
  assert.equal(r.execution.batch_spawn_error, null, "a cancelled batch had no spawn error");
  // What the cancellation signals came to is part of the record, not only a
  // stderr line: the batch was observed to close, and on Windows the one
  // taskkill request of this path was accepted.
  assert.equal(typeof r.execution.signal_delivery, "object");
  assert.equal(r.execution.signal_delivery.closed, true);
  assert.ok(r.execution.signal_delivery.undelivered.every(item => typeof item === "string"));
  if (process.platform === "win32") assert.deepEqual(r.execution.signal_delivery.undelivered, []);
  // The receipt is whatever the batch wrote before it ended: a cancelled
  // envelope (the POSIX cooperative path), or nothing but the ordinary
  // 0-byte file it reserves before a shard starts (the Windows hard kill).
  // Both are consistent lifecycles; neither is a completion.
  const receiptBytes = fs.statSync(path.join(job, "receipt.json")).size;
  assert.equal(r.execution.receipt_exists, receiptBytes > 0);
  const report = verify(job);
  assert.equal(report.integrity, "match");
  assert.equal(report.shard_archive_binding,
    receiptBytes > 0 ? "completion_bound_plan_and_per_shard_records" : "none_no_receipt");
  assert.equal(report.termination_confirmed, false, "an observed exit of the batch is not a confirmed termination");
  // Only the two pids this job recorded are checked, with signal 0.
  await until(() => pidState(batchPid) === "gone" && pidState(fixturePid) === "gone");
  assert.equal(fs.existsSync(path.join(slotRoot, "mmx/slot-0")), true);
  // One launch intent only: the cancel started nothing new and replayed nothing.
  assert.equal(archiveEntries(shardsOf(job)).filter(f => f.endsWith(".started.json")).length, 1);
  assert.deepEqual(fs.readFileSync(path.join(job, "launch.json")), launchBefore, "no new worker was launched");
  const executionBefore = fs.readFileSync(path.join(job, "execution.json"));
  assert.equal(start(job, options).reused, true);
  // Exit code 2 here is the replay refusal of a second worker, not the exit
  // code of the cancelled worker: that one is detached and this test does not
  // observe it.
  const replay = cli(["worker", job]);
  assert.equal(replay.status, 2); assert.equal(JSON.parse(replay.stdout).status, "supervisor_error");
  assert.deepEqual(fs.readFileSync(path.join(job, "execution.json")), executionBefore);
});

test("pid probe: only ESRCH reads as gone, an unsignallable pid stays alive and an unknown result is an error", async () => {
  // Real process, signal 0 only: the owned child is alive, then gone once
  // its exit was observed. This is the platform fact the probe relies on.
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 100)"],
    { stdio: "ignore", env: cleanEnv(), windowsHide: true, shell: false });
  const closed = new Promise(resolve => child.once("close", resolve));
  assert.equal(pidState(child.pid), "alive");
  await closed;
  assert.equal(pidState(child.pid), "gone");
  // Refusals are never read as "gone".
  const refuse = code => () => { throw Object.assign(new Error(code), { code }); };
  assert.equal(pidState(1, refuse("EPERM")), "alive");
  assert.equal(pidState(1, refuse("EACCES")), "alive");
  assert.equal(pidState(1, refuse("ESRCH")), "gone");
  for (const code of ["EINVAL", "EAGAIN", "ENOSYS", "UNKNOWN"]) assert.throws(() => pidState(1, refuse(code)), /existence unknown/, code);
  for (const bad of [0, -1, 1.5, NaN, "123", null, undefined]) assert.throws(() => pidState(bad), /positive integer/, String(bad));
});

test("slot deadline leaves a terminal no-launch record without stealing a stale owner", async () => {
  const c = setup(); const owner = await require("../scripts/mmx-provider-slot.js").acquireMmxSlot({ root: path.join(c.dir, "slots") });
  const job = start(path.join(c.dir, "job"), [...c.options, "--slot-wait-ms", "10"]).job_dir;
  const r = await finished(job); assert.equal(r.execution.batch_started, false); assert.equal(r.execution.slot_error, "MMX_SLOT_BUSY");
  assert.equal(fs.existsSync(owner.path), true); owner.release();
});

test("failed transport retains its slot and cannot replay using its existing key", async () => {
  const c = setup("FIXTURE_TRANSPORT_FAIL\n"); const job = start(path.join(c.dir, "job"), c.options).job_dir;
  const r = await finished(job); assert.equal(r.receipt.transport_gate, "NOT_EVALUATED");
  assert.equal(r.execution.slot_released, false); assert.equal(fs.existsSync(path.join(c.dir, "slots/mmx/slot-0")), true);
  assert.equal(start(job, c.options).reused, true); assert.equal(cli(["worker", job]).status, 2);
});

test("permanent worker claim survives a supervisor crash with uncertain completion", { skip: process.platform === "win32" }, async () => {
  const c = setup(); const options = [...c.options, "--fixture-delay-ms", "400"];
  const job = start(path.join(c.dir, "job"), options).job_dir;
  const { started } = await awaitBatchStart(job); process.kill(started.supervisor_pid, "SIGKILL");
  await until(() => fs.existsSync(path.join(job, "receipt.json.shards/000.input/fixture-end.json")));
  assert.equal(status(job).status, "unknown"); assert.equal(fs.existsSync(path.join(job, "worker.lock")), true);
  assert.equal(fs.existsSync(path.join(c.dir, "slots/mmx/slot-0")), true);
  assert.equal(start(job, options).reused, true); assert.equal(cli(["worker", job]).status, 2);
});

test("importing parsers installs no signal handlers and durable concurrency stays one", () => {
  const c = setup(); assert.throws(() => start(path.join(c.dir, "bad"), [...c.options, "--concurrency", "2"]), /concurrency/);
  const code = `const b=['SIGTERM','SIGINT','SIGHUP'].map(s=>process.listenerCount(s));require(${JSON.stringify(script)});console.log(JSON.stringify(['SIGTERM','SIGINT','SIGHUP'].map((s,i)=>process.listenerCount(s)-b[i])));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: cleanEnv() });
  assert.equal(r.status, 0); assert.deepEqual(JSON.parse(r.stdout), [0, 0, 0]);
});


test("SIGHUP after submitter disconnect does not cancel the worker", { skip: process.platform === "win32" }, async () => {
  const c = setup(); const job = start(path.join(c.dir, "job"), [...c.options, "--fixture-delay-ms", "400"]).job_dir;
  await until(() => fs.existsSync(path.join(job, "started.json")));
  process.kill(read(job, "started.json").supervisor_pid, "SIGHUP");
  const result = await finished(job); assert.equal(result.execution.reason, "child_exit");
  assert.equal(result.receipt.transport_gate, "PASS"); assert.equal(fs.existsSync(path.join(job, "cancel.request")), false);
});

test("completion publication failure retains the slot and cannot restart the worker", async () => {
  const c = setup(); const job = start(path.join(c.dir, "job"), [...c.options, "--fixture-delay-ms", "400"]).job_dir;
  await awaitBatchStart(job);
  fs.mkdirSync(path.join(job, "completion.json"));
  await until(() => fs.existsSync(path.join(job, "execution.json")));
  assert.equal(status(job).status, "unknown");
  assert.equal(fs.existsSync(path.join(c.dir, "slots/mmx/slot-0")), true);
  assert.equal(fs.existsSync(path.join(job, "slot-release.json")), false);
  assert.equal(cli(["worker", job]).status, 2);
});


test("logical-shard limits and exact CLI version options are preserved in identity", async () => {
  const c = setup("S".repeat(9000)); const jobs = path.join(c.dir, "jobs");
  assert.throws(() => submit(jobs, "too-large", [...c.options, "--shard-max-bytes", "8192"]), /exceeds/);
  assert.equal(fs.existsSync(jobs), false);
  const options = [...c.options, "--shard-max-bytes", "12288", "--expected-cli-version", "1.0.29"];
  const job = submit(jobs, "bound-options", options).job_dir; await finished(job);
  const req = read(job, "request.json");
  assert.equal(req.batch_args[req.batch_args.indexOf("--shard-max-bytes") + 1], "12288");
  assert.equal(req.batch_args[req.batch_args.indexOf("--expected-cli-version") + 1], "1.0.29");
  assert.equal(status(job).receipt.batch.logical_sharding.max_prompt_bytes, 12288);
  assert.throws(() => submit(jobs, "bound-options", [...c.options, "--shard-max-bytes", "16384", "--expected-cli-version", "1.0.29"]), /idempotency conflict/);
  assert.throws(() => submit(jobs, "bound-options", [...c.options, "--shard-max-bytes", "12288", "--expected-cli-version", "1.0.30"]), /idempotency conflict/);
});


test("directory fsync failure after completion link remains UNKNOWN and retains the slot", { skip: process.platform !== "linux" }, async () => {
  const c = setup(); const seed = start(path.join(c.dir, "seed"), c.options).job_dir;
  await finished(seed); await until(() => fs.existsSync(path.join(seed, "slot-release.json")));
  // Prepare another fixture request with the same content/options and relocated
  // absolute snapshot paths; no output evidence or permanent worker claim is copied.
  const job = path.join(c.dir, "sync-failure"); fs.mkdirSync(job, { mode: 0o700 });
  fs.cpSync(path.join(seed, "input"), path.join(job, "input"), { recursive: true });
  const request = fs.readFileSync(path.join(seed, "request.json"), "utf8").split(seed).join(job);
  fs.writeFileSync(path.join(job, "request.json"), request);
  fs.writeFileSync(path.join(job, "request-digest.json"), JSON.stringify(fp(path.join(job, "request.json"))));
  const fault = path.join(c.dir, "fsync-fault.cjs");
  fs.writeFileSync(fault, `const fs=require('node:fs');const path=require('node:path');
const job=${JSON.stringify(job)};const dir=fs.statSync(job);const original=fs.fsyncSync;
fs.fsyncSync=function(fd){const st=fs.fstatSync(fd);
 if(st.isDirectory()&&st.dev===dir.dev&&st.ino===dir.ino&&fs.existsSync(path.join(job,'completion.json')))
   throw Object.assign(new Error('synthetic directory fsync failure'),{code:'EIO'});
 return original.call(fs,fd);};`);
  const run = spawnSync(process.execPath, ["--require", fault, script, "worker", job], { encoding: "utf8", timeout: 10000, env: cleanEnv() });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.equal(fs.existsSync(path.join(job, "completion.json")), true, "fault is after the visible link");
  assert.equal(fs.existsSync(path.join(job, "completion-confirmed.json")), false);
  assert.equal(status(job).status, "unknown"); assert.equal(verify(job).integrity, "incomplete");
  assert.equal(fs.existsSync(path.join(c.dir, "slots/mmx/slot-0")), true);
  assert.equal(fs.existsSync(path.join(job, "slot-release.json")), false);
  assert.equal(cli(["worker", job]).status, 2);
});

// ---------------------------------------------------------------------------
// F02: the completion record is bound to the shard archive plan. The expected
// archive set is derived from that plan and the per-shard execution state,
// never from whatever survived on disk. status/verify are read-only.
// ---------------------------------------------------------------------------
function archiveEntries(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) archiveEntries(file, base, out); else out.push(path.relative(base, file).split(path.sep).join("/"));
  }
  return out.sort();
}
const shardsOf = job => path.join(job, "receipt.json.shards");
const BINDING = "completion_bound_plan_and_per_shard_records";

test("F02: completion is bound to the shard plan and the archive verifies as a whole", async () => {
  const c = setup(); const job = start(path.join(c.dir, "job"), c.options).job_dir;
  const result = await finished(job);
  assert.equal(result.execution.shard_archive_binding, BINDING);
  const report = verify(job);
  assert.equal(report.integrity, "match");
  assert.equal(report.record_format, 5);
  assert.equal(report.shard_archive_binding, BINDING);
  assert.equal(read(job, "completion.json").shard_plan.sha256, fp(path.join(shardsOf(job), "plan.json")).sha256);
  assert.deepEqual(archiveEntries(shardsOf(job)), ["000.input/fixture-end.json", "000.input/fixture-start.json", "000.input/shard-0.txt",
    "000.json", "000.raw.json", "000.started.json", "plan.json", "profile.json"]);
});

const tampers = [
  ["raw shard receipt deleted", job => fs.unlinkSync(path.join(shardsOf(job), "000.raw.json"))],
  ["raw shard receipt truncated", job => fs.truncateSync(path.join(shardsOf(job), "000.raw.json"), 8)],
  ["per-shard record corrupted", job => fs.appendFileSync(path.join(shardsOf(job), "000.json"), "corrupt")],
  ["per-shard record content rewritten", job => { const file = path.join(shardsOf(job), "000.json"); const record = JSON.parse(fs.readFileSync(file, "utf8")); record.text = "FORGED REPLACEMENT"; fs.writeFileSync(file, JSON.stringify(record, null, 2) + "\n"); }],
  ["plan metadata rewritten", job => { const file = path.join(shardsOf(job), "plan.json"); const plan = JSON.parse(fs.readFileSync(file, "utf8")); plan.shards[0].material_sha256 = "f".repeat(64); fs.writeFileSync(file, JSON.stringify(plan, null, 2) + "\n"); }],
  ["whole archive deleted", job => { for (const rel of archiveEntries(shardsOf(job)).slice().reverse()) fs.unlinkSync(path.join(shardsOf(job), rel)); fs.rmdirSync(path.join(shardsOf(job), "000.input")); fs.rmdirSync(shardsOf(job)); }],
  ["launch intent deleted", job => fs.unlinkSync(path.join(shardsOf(job), "000.started.json"))],
  ["unexpected archive entry", job => fs.writeFileSync(path.join(shardsOf(job), "999.json"), "{}\n")],
  ["sealed input snapshot rewritten", job => fs.writeFileSync(path.join(shardsOf(job), "000.input", "shard-0.txt"), "REWRITTEN\n")],
  ["sealed profile replaced", job => fs.writeFileSync(path.join(shardsOf(job), "profile.json"), "{}\n")],
];
for (const [name, mutate] of tampers) {
  test(`F02: ${name} is reported corrupt and never repaired`, async () => {
    const c = setup(); const job = start(path.join(c.dir, "job"), c.options).job_dir; await finished(job);
    assert.equal(verify(job).integrity, "match");
    // Let the worker finish its own release bookkeeping first: a tamper must
    // not race with it. On Windows no release happens at all.
    if (process.platform !== "win32") await until(() => status(job).execution?.slot_released === true);
    mutate(job);
    const slotRoot = path.join(c.dir, "slots"), slotsBefore = archiveEntries(slotRoot), archiveBefore = archiveEntries(shardsOf(job));
    assert.equal(verify(job).integrity, "corrupt", name);
    assert.equal(verify(job).integrity, "corrupt", "repeated read-only queries agree");
    assert.equal(status(job).status, "unknown", name);
    assert.deepEqual(archiveEntries(shardsOf(job)), archiveBefore, "inspection never rewrites the archive");
    assert.deepEqual(archiveEntries(slotRoot), slotsBefore, "inspection never touches the provider slot");
    assert.equal(start(job, c.options).reused, true, "the same key resolves to the same job");
    assert.equal(cli(["worker", job]).status, 2, "corruption never starts another worker");
  });
}

test("F02: a raw receipt swapped in from another material is rejected", async () => {
  const c = setup(); const job = start(path.join(c.dir, "job"), c.options).job_dir; await finished(job);
  const prompt = path.join(c.dir, "other.txt"); fs.writeFileSync(prompt, "SYNTHETIC REQUEST B\n");
  const other = start(path.join(c.dir, "other"), ["--backend", "fixture", "--prompt-file", prompt, "--slot-root", path.join(c.dir, "slots-other")]).job_dir;
  await finished(other);
  if (process.platform !== "win32") await until(() => status(job).execution?.slot_released === true);
  fs.copyFileSync(path.join(shardsOf(other), "000.raw.json"), path.join(shardsOf(job), "000.raw.json"));
  assert.equal(verify(job).integrity, "corrupt");
  assert.equal(status(job).status, "unknown");
});

test("F02: an archive directory redirected elsewhere is rejected", { skip: process.platform === "win32" }, async () => {
  const c = setup(); const job = start(path.join(c.dir, "job"), c.options).job_dir; await finished(job);
  const outside = path.join(c.dir, "moved-archive"); fs.renameSync(shardsOf(job), outside);
  fs.symlinkSync(outside, shardsOf(job), "dir");
  assert.equal(verify(job).integrity, "corrupt");
});

test("F02: a failed shard carries its intent and record but promises no raw receipt", async () => {
  const c = setup("FIXTURE_TRANSPORT_FAIL\n"); const job = start(path.join(c.dir, "job"), c.options).job_dir; await finished(job);
  assert.equal(read(job, "receipt.json").shards[0].raw_receipt_file, null);
  assert.equal(verify(job).integrity, "match");
  fs.writeFileSync(path.join(shardsOf(job), "000.raw.json"), "{}\n");
  assert.equal(verify(job).integrity, "corrupt", "a raw receipt the execution never promised is rejected");
});

test("F02: a job written by an earlier record format is not silently upgraded", async () => {
  const c = setup(); const job = start(path.join(c.dir, "job"), c.options).job_dir; await finished(job);
  const requestFile = path.join(job, "request.json"); const request = JSON.parse(fs.readFileSync(requestFile, "utf8"));
  request.format = 4; fs.writeFileSync(requestFile, JSON.stringify(request, null, 2) + "\n");
  fs.writeFileSync(path.join(job, "request-digest.json"), JSON.stringify(fp(requestFile)));
  assert.equal(status(job).status, "unknown");
  assert.equal(verify(job).integrity, "corrupt");
});

// ---------------------------------------------------------------------------
// Archive integrity boundary. The batch reserves receipt.json exclusively
// before a shard starts. An ordinary 0-byte reservation is a placeholder: a
// lifecycle recorded without a receipt is consistent with it. Anything else
// in its place, and any receipt the records did not declare, is refused.
// ---------------------------------------------------------------------------
const record = (job, file, value) => fs.writeFileSync(path.join(job, file), JSON.stringify(value, null, 2) + "\n");
// Re-bind the completion records to the current execution and completion
// bytes, as a consistent rewrite would do, so that only the changed receipt
// decides the outcome.
function rebind(job) {
  const completion = read(job, "completion.json"); completion.execution = fp(path.join(job, "execution.json"));
  record(job, "completion.json", completion);
  const confirmed = read(job, "completion-confirmed.json"); confirmed.completion = fp(path.join(job, "completion.json"));
  record(job, "completion-confirmed.json", confirmed);
}
async function cancelledLifecycle() {
  const c = setup(); const job = start(path.join(c.dir, "job"), [...c.options, "--fixture-delay-ms", "15000"]).job_dir;
  await awaitBatchStart(job); assert.equal(cancel(job).status, "cancel_requested"); await finished(job); return job;
}
// A lifecycle without a receipt, as the worker records a batch that died
// before writing its envelope. The Windows hard kill leaves exactly that
// natively. The POSIX cooperative cancel writes a cancelled envelope instead,
// so there the bound records are re-declared in the worker's own record shape.
async function lifecycleWithoutReceipt(t) {
  const job = await cancelledLifecycle();
  const execution = read(job, "execution.json"), native = execution.receipt_exists === false;
  if (!native) {
    execution.receipt_exists = false; execution.outputs["receipt.json"] = null;
    record(job, "execution.json", execution);
    const completion = read(job, "completion.json"); completion.shard_plan = null;
    record(job, "completion.json", completion);
    rebind(job);
    fs.truncateSync(path.join(job, "receipt.json"), 0);
  }
  t?.diagnostic(native ? "placeholder left natively by the cancelled batch" : "placeholder re-declared from a POSIX cancelled envelope");
  const stat = fs.lstatSync(path.join(job, "receipt.json"));
  assert.ok(stat.isFile() && stat.size === 0, "an ordinary empty placeholder");
  return job;
}

test("archive: an ordinary empty placeholder verifies without a receipt, and that match does not cover the shard archive", async t => {
  const job = await lifecycleWithoutReceipt(t);
  const report = verify(job);
  assert.equal(report.integrity, "match");
  assert.equal(report.state, "cancelled");
  assert.equal(report.shard_archive_binding, "none_no_receipt");
  assert.equal(read(job, "execution.json").receipt_exists, false);
  // The match binds the lifecycle records only. Without a receipt the shard
  // archive is not bound, so damage inside it is not detected by this
  // integrity result: it is not a statement about that directory.
  const unbound = path.join(shardsOf(job), "000.input", "fixture-start.json");
  assert.equal(fs.existsSync(unbound), true);
  fs.unlinkSync(unbound);
  assert.equal(verify(job).integrity, "match", "an unbound archive entry lies outside a no-receipt match");
});

test("archive: a bound receipt truncated to 0 bytes is corrupt", async () => {
  const c = setup(); const job = start(path.join(c.dir, "job"), c.options).job_dir; await finished(job);
  if (process.platform !== "win32") await until(() => status(job).execution?.slot_released === true);
  assert.equal(verify(job).integrity, "match");
  fs.truncateSync(path.join(job, "receipt.json"), 0);
  assert.equal(verify(job).integrity, "corrupt", "the records promise bytes that are gone");
  assert.equal(status(job).status, "unknown");
});

test("archive: a non-empty but incomplete receipt is not a valid completion record", async () => {
  const c = setup(); const job = start(path.join(c.dir, "job"), c.options).job_dir; await finished(job);
  if (process.platform !== "win32") await until(() => status(job).execution?.slot_released === true);
  const receiptFile = path.join(job, "receipt.json");
  fs.truncateSync(receiptFile, Math.floor(fs.statSync(receiptFile).size / 2));
  assert.ok(fs.statSync(receiptFile).size > 0);
  assert.equal(verify(job).integrity, "corrupt", "the bound bytes changed");
  // Re-bound as a consistent rewrite would be, the truncated envelope still
  // fails: the execution cannot be read against an incomplete receipt.
  const execution = read(job, "execution.json"); execution.outputs["receipt.json"] = fp(receiptFile);
  record(job, "execution.json", execution); rebind(job);
  assert.equal(verify(job).integrity, "corrupt", "an incomplete envelope never passes");
  assert.equal(status(job).status, "unknown");
});

test("archive: a receipt that appears after the records declared none is refused", async t => {
  const job = await lifecycleWithoutReceipt(t);
  assert.equal(verify(job).integrity, "match");
  fs.writeFileSync(path.join(job, "receipt.json"), '{"status":"cancelled"}\n');
  assert.equal(verify(job).integrity, "corrupt", "a receipt the execution did not declare");
  assert.equal(status(job).status, "unknown");
  assert.equal(cli(["worker", job]).status, 2, "and nothing restarts to make sense of it");
});

test("archive: a placeholder that is not an ordinary file is refused", async t => {
  const job = await lifecycleWithoutReceipt(t);
  const file = path.join(job, "receipt.json");
  fs.unlinkSync(file); fs.mkdirSync(file);
  assert.equal(verify(job).integrity, "corrupt", "a directory in its place is not a placeholder");
  assert.equal(status(job).status, "unknown");
  // The ordinary empty file is the placeholder again.
  fs.rmdirSync(file); fs.writeFileSync(file, "");
  assert.equal(verify(job).integrity, "match");
});

test("archive: a placeholder replaced by a symbolic link is refused", { skip: process.platform === "win32" }, async t => {
  const job = await lifecycleWithoutReceipt(t);
  const file = path.join(job, "receipt.json"), target = path.join(root, "placeholder-target");
  fs.writeFileSync(target, "");
  fs.unlinkSync(file); fs.symlinkSync(target, file);
  assert.equal(verify(job).integrity, "corrupt", "a link to an empty file is not an ordinary placeholder");
  assert.equal(status(job).status, "unknown");
  fs.writeFileSync(target, '{"status":"cancelled"}\n');
  assert.equal(verify(job).integrity, "corrupt", "nor is a link to a non-empty file");
});

// ---------------------------------------------------------------------------
// V2.2.3: the execution record tells three lifecycles apart: never asked to
// start, asked and failed to start, and started. A ChildProcess object is a
// request, not a process: "started" is the 'spawn' event.
// ---------------------------------------------------------------------------
test("batchFacts: a requested start, an observed spawn, a failed creation and an observed close are different facts", () => {
  const child = { pid: 4242 };
  const facts = { child: null, spawned: false, closed: null, spawnError: null };
  assert.deepEqual(batchFacts(facts),
    { batch_spawn_requested: false, batch_started: false, batch_spawn_error: null, batch_exit_observed: false, exit_code: null, signal: null });
  // Asked, created, ran, closed: the ordinary lifecycle.
  assert.deepEqual(batchFacts({ child, spawned: true, closed: { code: 0, signal: null }, spawnError: null }),
    { batch_spawn_requested: true, batch_started: true, batch_spawn_error: null, batch_exit_observed: true, exit_code: 0, signal: null });
  // Asked and refused by the operating system: Node emits 'error' and then
  // 'close' with a negative code (-4058 for a missing executable on this
  // Windows host) and never 'spawn'. This used to be recorded as started.
  assert.deepEqual(batchFacts({ child, spawned: false, closed: { code: -4058, signal: null }, spawnError: "ENOENT" }),
    { batch_spawn_requested: true, batch_started: false, batch_spawn_error: "ENOENT", batch_exit_observed: true, exit_code: -4058, signal: null });
  // A refused kill() after a successful start is not a spawn error.
  assert.equal(batchFacts({ child, spawned: true, closed: null, spawnError: "EPERM" }).batch_spawn_error, null);
  // Asked, not yet created, nothing observed: no error is invented.
  assert.deepEqual(batchFacts({ child, spawned: false, closed: null, spawnError: null }),
    { batch_spawn_requested: true, batch_started: false, batch_spawn_error: null, batch_exit_observed: false, exit_code: null, signal: null });
});

async function completedLifecycle() {
  const c = setup(); const job = start(path.join(c.dir, "job"), c.options).job_dir; await finished(job); return job;
}

test("execution record: a normal completion states a started batch, no spawn error and no delivery record", async () => {
  const job = await completedLifecycle(); const execution = read(job, "execution.json");
  assert.equal(execution.batch_spawn_requested, true);
  assert.equal(execution.batch_started, true);
  assert.equal(execution.batch_spawn_error, null);
  assert.equal(execution.signal_delivery, null);
  assert.equal(read(job, "started.json").batch_spawn_requested, true);
  assert.equal(verify(job).integrity, "match");
  assert.equal(verify(job).record_format, 5);
});

// Rewrites the execution record of a job from its original, as a consistent
// rewrite would do, and returns what verify() then says about it.
function withExecution(job, change) {
  const original = read(job, "execution.json");
  const execution = JSON.parse(JSON.stringify(original));
  change(execution);
  record(job, "execution.json", execution); rebind(job);
  const report = verify(job);
  record(job, "execution.json", original); rebind(job);
  return report;
}

test("execution record: the lifecycles cannot be mixed, and a mixed record fails closed", async () => {
  const job = await completedLifecycle();
  assert.equal(withExecution(job, () => {}).integrity, "match", "rewriting the same record is still consistent");
  assert.equal(withExecution(job, e => { e.batch_spawn_error = "ENOENT"; }).integrity, "corrupt",
    "a started batch does not also carry a spawn error");
  assert.equal(withExecution(job, e => { e.batch_started = false; }).integrity, "corrupt",
    "a failed start must report an error code");
  assert.equal(withExecution(job, e => { e.batch_spawn_requested = false; }).integrity, "corrupt",
    "started.json says the start was requested");
  assert.equal(withExecution(job, e => { e.signal_delivery = { closed: true, undelivered: [] }; }).integrity, "corrupt",
    "a batch that was not cancelled carries no delivery record");
  assert.equal(withExecution(job, e => { e.signal_delivery = { closed: true, undelivered: "none" }; }).integrity, "corrupt",
    "the delivery record has a shape");
  assert.equal(withExecution(job, e => { delete e.batch_spawn_requested; }).integrity, "corrupt",
    "a record of the current format states whether the start was requested");
});

test("execution record: a cancelled batch carries what its signals came to, and loses integrity without it", async () => {
  const job = await cancelledLifecycle(); const execution = read(job, "execution.json");
  assert.ok(["cancelled", "supervisor_timeout"].includes(execution.reason));
  assert.equal(typeof execution.signal_delivery, "object");
  assert.equal(execution.signal_delivery.closed, true);
  assert.equal(withExecution(job, e => { e.signal_delivery = null; }).integrity, "corrupt",
    "a cancellation without its delivery record is not a consistent record");
  assert.equal(withExecution(job, e => { e.signal_delivery.closed = "yes"; }).integrity, "corrupt");
});
