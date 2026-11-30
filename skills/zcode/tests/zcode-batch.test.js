"use strict";

// Offline contract tests for zcode-batch.js. No real model calls: every shard
// is served by a fake wrapper (ZCODE_BATCH_WRAPPER) that scripts replies from
// the prompt content and a per-shard invocation counter.

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, spawn } = require("node:child_process");
const { cleanEnv, fixtureEnv } = require("./support/env.js");
const { track, stop, teardown } = require("./support/teardown.js");

const skillRoot = path.resolve(__dirname, "..");
const batch = path.join(skillRoot, "scripts", "zcode-batch.js");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-batch-contract-"));
const archiveTmp = path.join(root, "archives"); fs.mkdirSync(archiveTmp);
const fakeWrapper = path.join(root, "fake-wrapper.cjs");
const argsDump = path.join(root, "args-dump.txt");
const concLog = path.join(root, "conc.log");
const stateDir = path.join(root, "state");
const pidDir = path.join(root, "pids");
const idsFile = path.join(root, "ids.json");

fs.mkdirSync(stateDir);
fs.mkdirSync(pidDir);
// Recorded fixture pids (SIGTERM-deaf wrappers, detached pipe holders) are
// proven against their command-line marker before any signal; dead or reused
// pids are skipped (V2.2.1 D6).
after(async () => {
  try {
    for (const name of fs.readdirSync(pidDir)) {
      const pid = Number(fs.readFileSync(path.join(pidDir, name), "utf8"));
      if (Number.isSafeInteger(pid) && pid > 0) {
        track({ pid, marker: name.startsWith("hang-") ? fakeWrapper : "zcode-batch-contract-pipe-holder" });
      }
    }
    await teardown();
  } finally { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }
});
// The upstream validator requires a nonempty unique array of plain id
// STRINGS; an object array is rejected as input_error.
fs.writeFileSync(idsFile, JSON.stringify(["E1", "E2"]));
fs.writeFileSync(fakeWrapper, `
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
const promptIndex = argv.indexOf("--prompt-file");
const promptFile = argv[promptIndex + 1];
const prompt = fs.readFileSync(promptFile, "utf8");
const counterFile = path.join(process.env.FAKE_STATE_DIR, path.basename(promptFile));
let invocations = 0;
try { invocations = Number(fs.readFileSync(counterFile, "utf8")) || 0; } catch {}
fs.writeFileSync(counterFile, String(invocations + 1));
if (process.env.FAKE_ARGS_DUMP) fs.appendFileSync(process.env.FAKE_ARGS_DUMP, argv.join(" ") + "\\n");
const ok = extra => Object.assign({
  status: "ok", cli_invoked: true, exit_code: 0, signal: null, complete: true,
  model: "GLM-5.3-Flash", provider: "ZCode", model_identity_source: "runtime.model_request",
  tool_calls: 0, tool_requests: 0, stop_reason: "stop", truncated: false,
  usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
  review_gate: "NOT_EVALUATED", artifacts_dir: "C:\\\\fake\\\\zcode-text-fake",
  cleanup_confirmed: true, cleanup_scope: "posix_process_group_only", text: "REPLY:" + prompt.trim().slice(0, 30),
}, extra);
const passReview = { version: 1, summary: "Checked: unit; Not checkable: none", findings: [] };
const failReview = { version: 1, summary: "Checked: unit; Not checkable: none", findings: [{
  kind: "confirmed_defect", severity: "P1", title: "defect", evidence_refs: ["E1"],
  condition: "a", impact: "b", recommendation: "c",
}] };
const reviewed = (review, gate, extra = {}) => ok({
  text: JSON.stringify(review), review, review_gate: gate, ...extra,
});
const digest = data => require("node:crypto").createHash("sha256").update(data).digest("hex");
const configIndex = argv.indexOf("--evidence-ids-file");
const bind = receipt => ({ ...receipt, batch_attempt_id: process.env.ZMX_BATCH_ATTEMPT_ID,
  batch_material_sha256: digest(fs.readFileSync(promptFile)),
  batch_config_sha256: configIndex < 0 ? "" : digest(fs.readFileSync(argv[configIndex + 1])) });
const emit = receipt => { process.stdout.write(JSON.stringify(bind(receipt)) + "\\n"); };
if (prompt.includes("CONC_PROBE")) {
  // Parallelism probe. START is written at once; the probe then blocks until
  // the test process releases the pair (it writes the release file once two
  // probes have started), so the lower bound does not depend on how far apart
  // a loaded host starts two wrappers: on 2026-11-30 the first pair started
  // 2933 ms apart under a synthetic load, beyond a former 2000 ms barrier,
  // and the measured peak was 1. The batch, not this wrapper, still caps the
  // parallelism the test measures.
  // Every wait is bounded by one value the test also uses
  // (FAKE_CONC_BARRIER_MS). A wait that runs out is a failure of the barrier:
  // the probe marks TIMEOUT, ends with an error receipt and never goes on to
  // emit a success receipt as if the pair had met. A later probe that sees a
  // TIMEOUT fails at once instead of waiting in turn (V2.2.3).
  const log = process.env.FAKE_CONC_LOG, release = process.env.FAKE_CONC_RELEASE;
  const bound = Number(process.env.FAKE_CONC_BARRIER_MS);
  const BARRIER_MS = Number.isSafeInteger(bound) && bound >= 100 && bound <= 60000 ? bound : 30000;
  if (!log || !release) return emit(ok());
  // Appending to the shared marker log can be refused for a moment on Windows
  // while the sibling probe creates or opens it (EPERM, observed 1 in 80
  // launches under load): retry briefly instead of crashing the probe.
  const mark = async kind => {
    for (let attempt = 0; ; attempt++) {
      try { fs.appendFileSync(log, kind + " " + process.pid + " " + Date.now() + "\\n"); return; }
      catch (error) {
        if (attempt >= 20 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
  };
  const counts = () => {
    const out = { START: 0, RELEASED: 0, END: 0, TIMEOUT: 0 };
    try {
      for (const line of fs.readFileSync(log, "utf8").split("\\n")) for (const kind of Object.keys(out)) if (line.startsWith(kind + " ")) out[kind]++;
    } catch {}
    return out;
  };
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const fail = text => {
    emit({ status: "cli_error", cli_invoked: true, complete: false, review_gate: "NOT_EVALUATED", exit_code: 3, signal: null,
      cleanup_confirmed: true, cleanup_scope: "posix_process_group_only", error: text });
    process.exitCode = 1;
  };
  const until = async (phase, ready, next) => {
    const began = Date.now();
    while (!ready() && Date.now() - began < BARRIER_MS) await pause(10);
    if (!ready()) { await mark("TIMEOUT " + phase); return fail("concurrency probe barrier timed out: " + phase); }
    return next();
  };
  // END closes the overlap window the test measures; it is the probe's own
  // marker written just before its receipt, not the process close.
  (async () => {
    if (counts().TIMEOUT > 0) return fail("another probe hit its barrier; this one did not wait");
    await mark("START");
    await until("release", () => fs.existsSync(release), async () => {
      await mark("RELEASED");
      // Hold only once a second released probe is alive: both probes of a
      // pair are alive at that moment by construction, then for a fixed
      // window.
      await until("partner", () => { const c = counts(); return c.RELEASED - c.END >= 2; }, () => pause(250));
      await mark("END");
      emit(ok());
    });
  })();
  return;
}
if (prompt.includes("OK_SIGNAL_EXIT")) {
  process.stdout.write(JSON.stringify(bind(ok())) + "\\n", () => process.kill(process.pid, "SIGTERM")); return;
}
if (prompt.includes("BAD_CLI_SIGNAL")) { emit(ok({ signal: "SIGTERM" })); return; }
if (prompt.includes("MISSING_TRUNCATED")) { const receipt = ok(); delete receipt.truncated; emit(receipt); return; }
if (prompt.includes("OUTPUT_OVERFLOW")) { process.stdout.write(Buffer.alloc(16 * 1024 * 1024 + 1024, 32)); return; }
if (prompt.includes("CRASH_HOLD")) { setTimeout(() => {}, 2500); return; }
if (prompt.includes("WRONG_BINDING")) { process.stdout.write(JSON.stringify(ok()) + "\\n"); return; }
if (prompt.includes("HANG_WRAPPER")) {
  if (process.env.FAKE_PID_DIR) fs.writeFileSync(path.join(process.env.FAKE_PID_DIR, "hang-" + path.basename(promptFile)), String(process.pid));
  process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); return;
}
if (prompt.includes("PIPE_HOLDER")) {
  // Finite, test-owned child keeps the inherited pipe open after the wrapper exits.
  const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{},11000); /* zcode-batch-contract-pipe-holder */"],
    { stdio: ["ignore", process.stdout, process.stderr], detached: true, windowsHide: true });
  if (process.env.FAKE_PID_DIR) fs.writeFileSync(path.join(process.env.FAKE_PID_DIR, "pipe-holder.pid"), String(child.pid));
  child.unref(); emit(ok()); return;
}
if (prompt.includes("CHILD_ERR")) { process.stdout.write("definitely not json"); process.exitCode = 1; return; }
if (prompt.includes("REVIEW_BAD_EXIT")) { emit(reviewed(passReview, "PASS")); process.exitCode = 9; return; }
if (prompt.includes("REVIEW_BAD_SIGNAL")) { emit(reviewed(passReview, "PASS")); process.kill(process.pid, "SIGTERM"); return; }
if (prompt.includes("REVIEW_DUP_KEY")) { process.stdout.write('{"status":"ok","status":"ok","review_gate":"PASS"}\\n'); return; }
if (prompt.includes("REVIEW_FAKE_GATE")) { emit(reviewed(passReview, "FAIL")); return; }
if (prompt.includes("REVIEW_CLEANUP_NULL")) { emit(reviewed(passReview, "PASS", { cleanup_confirmed: null })); return; }
if (prompt.includes("REVIEW_CLEANUP_SCOPE_MISSING")) {
  const receipt = reviewed(passReview, "PASS", { cleanup_confirmed: true }); delete receipt.cleanup_scope; emit(receipt); return;
}
if (prompt.includes("BUSINESS_CLEANED")) {
  // A normal business failure whose cleanup the wrapper reports as confirmed:
  // later shards must keep running (V2.2.1 D1).
  emit({ status: "cli_error", cli_invoked: true, complete: false, review_gate: "NOT_EVALUATED", exit_code: 3, signal: null,
    cleanup_confirmed: true, cleanup_scope: "posix_process_group_only" });
  process.exitCode = 1; return;
}
if (prompt.includes("CLEANUP_")) {
  // Every variant of failed, unknown or missing cleanup evidence. Only an
  // explicit true with a known scope is evidence (V2.2.1 D1).
  const receipt = { status: "cli_error", cli_invoked: true, complete: false, review_gate: "NOT_EVALUATED", exit_code: 3, signal: null,
    cleanup_confirmed: true, cleanup_scope: "posix_process_group_only" };
  if (prompt.includes("CLEANUP_FALSE")) receipt.cleanup_confirmed = false;
  if (prompt.includes("CLEANUP_NULL")) receipt.cleanup_confirmed = null;
  if (prompt.includes("CLEANUP_TYPE")) receipt.cleanup_confirmed = "yes";
  if (prompt.includes("CLEANUP_MISSING")) { delete receipt.cleanup_confirmed; delete receipt.cleanup_scope; }
  if (prompt.includes("CLEANUP_SCOPE_MISSING")) delete receipt.cleanup_scope;
  if (prompt.includes("CLEANUP_SCOPE_UNKNOWN")) receipt.cleanup_scope = "whole_machine";
  if (prompt.includes("CLEANUP_SCOPE_DESC_UNVERIFIED")) receipt.cleanup_scope = "descendants_unverified";
  emit(receipt); process.exitCode = 1; return;
}
if (prompt.includes("REVIEW_MODEL_FALSE")) { emit(reviewed(passReview, "PASS", { model_identity_source: "environment" })); return; }
if (prompt.includes("REVIEW_TOOLS")) { emit(reviewed(passReview, "PASS", { tool_calls: 1 })); return; }
if (prompt.includes("REVIEW_PASS")) { emit(reviewed(passReview, "PASS")); return; }
if (prompt.includes("REVIEW_FAIL")) { emit(reviewed(failReview, "FAIL")); return; }
if (prompt.includes("AUTH_ERR")) { emit({ status: "auth_error", cli_invoked: false, complete: false, review_gate: "NOT_EVALUATED", error: "auth failed" }); return; }
if (prompt.includes("POLICY_ERR")) { emit({ status: "policy_violation", cli_invoked: true, complete: false, review_gate: "NOT_EVALUATED", error: "tool used" }); return; }
if (prompt.includes("TRUNC")) { emit(ok({ truncated: true, complete: false, stop_reason: "max_tokens", review_gate: "PASS" })); return; }
if (prompt.includes("QUOTA_ONCE") && invocations === 0) { emit({ status: "quota_error", cli_invoked: true, complete: false, review_gate: "NOT_EVALUATED", error: "rate limited", cleanup_confirmed: true, cleanup_scope: "posix_process_group_only" }); return; }
if (prompt.includes("TIMEOUT_ONCE") && invocations === 0) { emit({ status: "timeout", cli_invoked: true, complete: false, review_gate: "NOT_EVALUATED", error: "timed out", cleanup_confirmed: true, cleanup_scope: "posix_process_group_only" }); return; }
if (prompt.includes("QUOTA_ALWAYS")) { emit({ status: "quota_error", cli_invoked: true, complete: false, review_gate: "NOT_EVALUATED", error: "rate limited", cleanup_confirmed: true, cleanup_scope: "posix_process_group_only" }); return; }
emit(ok());
`);

function runBatch(args, extraEnv = {}) {
  return spawnSync(process.execPath, [batch, ...args], {
    encoding: "utf8", windowsHide: true, shell: false, timeout: 20000,
    env: cleanEnv({ TMPDIR: archiveTmp, TMP: archiveTmp, TEMP: archiveTmp, ...fixtureEnv("zcode", fakeWrapper), FAKE_STATE_DIR: stateDir,
                    FAKE_PID_DIR: pidDir, FAKE_ARGS_DUMP: argsDump, FAKE_CONC_LOG: concLog, ZCODE_BATCH_RETRY_MS: "10", ...extraEnv }),
  });
}

function receiptOf(run) {
  assert.ok(run.status === 0 || run.status === 1, `batch spawn failed: ${run.stderr}`);
  assert.ok(run.stdout.trim().length > 0, "batch produced no stdout envelope");
  return JSON.parse(run.stdout.trim().split("\n").pop());
}

function shardFile(name, content) {
  const file = path.join(root, name);
  fs.writeFileSync(file, content);
  return file;
}

test("usage: rejects a request with no shard source", () => {
  assert.equal(receiptOf(runBatch([])).status, "usage_error");
});

test("usage: rejects --prompt-file combined with --prompts-dir", () => {
  const run = runBatch(["--prompt-file", shardFile("x.txt", "hi"), "--prompts-dir", root]);
  assert.equal(receiptOf(run).status, "usage_error");
});

test("usage: rejects unknown flags entirely", () => {
  assert.equal(receiptOf(runBatch(["--prompt-file", shardFile("x.txt", "hi"), "--evil", "1"])).status, "usage_error");
});

test("usage: rejects duplicate prompt files", () => {
  const file = shardFile("dup.txt", "hi");
  assert.equal(receiptOf(runBatch(["--prompt-file", file, "--prompt-file", file])).status, "usage_error");
});

test("usage: rejects a missing prompt file", () => {
  assert.equal(receiptOf(runBatch(["--prompt-file", path.join(root, "nope.txt")])).status, "usage_error");
});

test("usage: concurrency outside 1..8 is refused", () => {
  assert.equal(receiptOf(runBatch(["--prompt-file", shardFile("x.txt", "hi"), "--concurrency", "9"])).status, "usage_error");
});

test("usage: mode and evidence-id combinations follow the single-shot contract", () => {
  const file = shardFile("x.txt", "hi");
  assert.equal(receiptOf(runBatch(["--prompt-file", file, "--mode", "review"])).status, "usage_error");
  assert.equal(receiptOf(runBatch(["--prompt-file", file, "--mode", "chat", "--evidence-ids-file", idsFile])).status, "usage_error");
  assert.equal(receiptOf(runBatch(["--prompt-file", file, "--mode", "bogus"])).status, "usage_error");
});

test("usage: a missing evidence-ids file fails fast at the batch level", () => {
  const file = shardFile("x.txt", "hi");
  const missing = path.join(root, "no-such-ids.json");
  const run = runBatch(["--prompt-file", file, "--mode", "review", "--evidence-ids-file", missing]);
  assert.equal(receiptOf(run).status, "usage_error");
  assert.ok(run.stderr === "", "no wrapper is spawned for a batch-level usage error");
});

test("usage: a malformed evidence-ids file fails fast at the batch level", () => {
  const file = shardFile("x.txt", "hi");
  const bad = path.join(root, "bad-ids.json");
  fs.writeFileSync(bad, JSON.stringify([{ id: "E1", quote: "q" }]));
  const run = runBatch(["--prompt-file", file, "--mode", "review", "--evidence-ids-file", bad]);
  assert.equal(receiptOf(run).status, "usage_error");
});

test("usage: a repeated flag is refused instead of silently taking the last value", () => {
  const file = shardFile("x.txt", "hi");
  const run = runBatch(["--prompt-file", file, "--mode", "chat", "--mode", "review"]);
  assert.equal(receiptOf(run).status, "usage_error");
});

test("pass-through: mode, evidence ids, cli path and timeout reach every shard", () => {
  const before = fs.existsSync(argsDump) ? fs.readFileSync(argsDump, "utf8").split("\n").filter(Boolean).length : 0;
  const file = shardFile("pt.txt", "plain shard");
  const run = runBatch(["--prompt-file", file, "--mode", "review", "--evidence-ids-file", idsFile,
    "--cli-path", "C:\\fake\\zcode.cmd", "--timeout-seconds", "123"]);
  assert.equal(run.status, 0);
  const line = fs.readFileSync(argsDump, "utf8").split("\n").filter(Boolean).slice(before)[0];
  assert.ok(line.includes("--mode review"));
  assert.ok(line.includes("--evidence-ids-file"));
  assert.ok(line.includes("--cli-path"));
  assert.ok(line.includes("--timeout-seconds 123"));
});

test("all shards PASS: content and transport gates PASS, input order preserved", () => {
  const files = [shardFile("r2.txt", "REVIEW_PASS two"), shardFile("r1.txt", "REVIEW_PASS one")];
  const run = runBatch(["--prompt-file", files[0], "--prompt-file", files[1], "--mode", "review", "--evidence-ids-file", idsFile, "--concurrency", "2"]);
  const receipt = receiptOf(run);
  assert.equal(run.status, 0);
  assert.equal(receipt.gate, "PASS");
  assert.equal(receipt.transport_gate, "PASS");
  assert.equal(receipt.status, "ok");
  assert.deepEqual(receipt.shards.map(s => s.shard), ["r2", "r1"]);
  assert.equal(receipt.batch.review_pass, 2);
});

test("PASS plus FAIL: content gate FAIL but the batch still exits 0", () => {
  const files = [shardFile("g1.txt", "REVIEW_PASS fine"), shardFile("g2.txt", "REVIEW_FAIL blocker")];
  const run = runBatch(["--prompt-file", files[0], "--prompt-file", files[1], "--mode", "review", "--evidence-ids-file", idsFile]);
  const receipt = receiptOf(run);
  assert.equal(run.status, 0, "a confirmed finding is a valid review result, not a transport failure");
  assert.equal(receipt.gate, "FAIL");
  assert.equal(receipt.transport_gate, "PASS");
  assert.equal(receipt.status, "ok");
  assert.equal(receipt.batch.review_fail, 1);
});

test("PASS plus NOT_EVALUATED: content gate stays NOT_EVALUATED", () => {
  const files = [shardFile("n1.txt", "REVIEW_PASS ok"), shardFile("n2.txt", "plain reply")];
  const run = runBatch(["--prompt-file", files[0], "--prompt-file", files[1], "--mode", "review", "--evidence-ids-file", idsFile]);
  const receipt = receiptOf(run);
  assert.equal(receipt.gate, "NOT_EVALUATED");
  assert.equal(receipt.transport_gate, "PASS");
});

test("chat mode: transport PASS but content gate never claims a review verdict", () => {
  const run = runBatch(["--prompt-file", shardFile("c.txt", "plain chat")]);
  const receipt = receiptOf(run);
  assert.equal(receipt.status, "ok");
  assert.equal(receipt.transport_gate, "PASS");
  assert.equal(receipt.gate, "NOT_EVALUATED");
  assert.equal(receipt.batch.mode, "chat");
});

test("content FAIL survives a transport failure on another shard", () => {
  const files = [shardFile("f1.txt", "REVIEW_FAIL blocker"), shardFile("f2.txt", "TRUNC incomplete")];
  const run = runBatch(["--prompt-file", files[0], "--prompt-file", files[1], "--mode", "review", "--evidence-ids-file", idsFile]);
  const receipt = receiptOf(run);
  assert.equal(run.status, 1);
  assert.equal(receipt.gate, "FAIL", "a confirmed finding is not masked by transport noise");
  assert.equal(receipt.transport_gate, "NOT_EVALUATED");
  assert.equal(receipt.status, "partial");
});

test("truncated shard: transport NOT_EVALUATED and counted", () => {
  const run = runBatch(["--prompt-file", shardFile("t.txt", "TRUNC shard")]);
  const receipt = receiptOf(run);
  assert.equal(run.status, 1);
  assert.equal(receipt.transport_gate, "NOT_EVALUATED");
  assert.equal(receipt.batch.truncated_or_incomplete, 1);
});

test("a truncated shard must not vote on the content gate", () => {
  // TRUNC replies with complete=false but a review_gate of its own; a shard
  // that was not fully delivered must not contribute to the review verdict.
  const files = [shardFile("tv.txt", "REVIEW_PASS delivered"), shardFile("tv2.txt", "TRUNC partial")];
  const run = runBatch(["--prompt-file", files[0], "--prompt-file", files[1], "--mode", "review", "--evidence-ids-file", idsFile]);
  const receipt = receiptOf(run);
  assert.equal(receipt.transport_gate, "NOT_EVALUATED");
  assert.equal(receipt.batch.review_pass, 1, "only the fully delivered shard votes");
  assert.equal(receipt.batch.truncated_or_incomplete, 1);
  assert.equal(receipt.gate, "NOT_EVALUATED", "a truncated shard cannot make the batch PASS");
});

test("default quota and timeout failures never replay", () => {
  for (const [name, marker, status] of [["q.txt","QUOTA_ONCE","quota_error"],["to.txt","TIMEOUT_ONCE","timeout"],["qa.txt","QUOTA_ALWAYS","quota_error"]]) {
    const run = runBatch(["--prompt-file", shardFile(name, marker + " shard")]);
    const receipt = receiptOf(run);
    assert.equal(run.status, 1);
    assert.equal(receipt.shards[0].status, status);
    assert.equal(receipt.shards[0].retried, false);
    assert.equal(fs.readFileSync(path.join(stateDir, name), "utf8"), "1");
  }
});

test("auth and policy failures are never retried", () => {
  for (const [name, marker, status] of [["auth.txt", "AUTH_ERR", "auth_error"], ["pol.txt", "POLICY_ERR", "policy_violation"]]) {
    const file = shardFile(name, marker + " shard");
    const run = runBatch(["--prompt-file", file]);
    const receipt = receiptOf(run);
    assert.equal(receipt.shards[0].status, status);
    assert.equal(receipt.shards[0].retried, false);
    assert.equal(fs.readFileSync(path.join(stateDir, name), "utf8"), "1");
  }
});

test("garbage stdout becomes child_error without crashing the batch", () => {
  const run = runBatch(["--prompt-file", shardFile("ce.txt", "CHILD_ERR shard")]);
  const receipt = receiptOf(run);
  assert.equal(run.status, 1);
  assert.equal(receipt.shards[0].status, "child_error");
  assert.equal(receipt.shards[0].error, "wrapper stdout was not valid JSON");
});

test("--prompts-dir: .txt only, natural order, receipt file mirrors stdout", () => {
  const dir = path.join(root, "shards");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "p1.txt"), "REVIEW_PASS one");
  fs.writeFileSync(path.join(dir, "p2.txt"), "REVIEW_PASS two");
  fs.writeFileSync(path.join(dir, "p10.txt"), "REVIEW_PASS ten");
  fs.writeFileSync(path.join(dir, "ignored.md"), "not a shard");
  const receiptPath = path.join(root, "receipt.json");
  const run = runBatch(["--prompts-dir", dir, "--mode", "review", "--evidence-ids-file", idsFile, "--receipt-file", receiptPath]);
  const receipt = receiptOf(run);
  assert.equal(run.status, 0);
  assert.equal(receipt.gate, "PASS");
  assert.deepEqual(receipt.shards.map(s => s.shard), ["p1", "p2", "p10"]);
  const onDisk = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  assert.equal(onDisk.receipt_file, receiptPath);
  assert.deepEqual(onDisk.shards.map(s => s.shard), ["p1", "p2", "p10"]);
});

// One barrier bound for the probes (through the environment) and for this
// test's own wait, so the two cannot disagree.
const CONC_BARRIER_MS = 30000;
const concLines = () => fs.existsSync(concLog) ? fs.readFileSync(concLog, "utf8").split("\n").filter(Boolean) : [];
// Judge of a concurrency-probe timeline. Pure: it decides the real run and
// the synthetic cases below, so what it rejects is tested, not assumed. END
// is the probe's own marker written just before its receipt: it closes the
// overlap window this judge measures, not the probe's operating-system exit.
function assessConcurrency(lines, expected = 2) {
  const parse = line => {
    const p = line.split(" ");
    if (p[0] === "TIMEOUT") return { kind: "TIMEOUT", detail: p[1], pid: p[2], ts: Number(p[3]) };
    return { kind: p[0], pid: p[1], ts: Number(p[2]), detail: "" };
  };
  const events = lines.filter(Boolean).map(parse);
  const problems = [];
  for (const e of events) {
    if (!["START", "RELEASED", "END", "TIMEOUT"].includes(e.kind) || !Number.isSafeInteger(e.ts)) problems.push(`malformed marker: ${JSON.stringify(e)}`);
  }
  const starts = events.filter(e => e.kind === "START").sort((a, b) => a.ts - b.ts);
  const timeouts = events.filter(e => e.kind === "TIMEOUT");
  if (timeouts.length) problems.push(`barrier timed out: ${timeouts.map(e => `${e.detail} (pid ${e.pid})`).join(", ")}`);
  const markers = new Map();
  for (const e of events) {
    const m = markers.get(e.pid) || {};
    m[e.kind] = (m[e.kind] ?? 0) + 1;
    markers.set(e.pid, m);
  }
  for (const [pid, m] of markers) {
    if ((m.START ?? 0) !== 1) problems.push(`pid ${pid}: ${m.START ?? 0} START markers, expected 1`);
    // A probe that timed out ends without END on purpose.
    if (!timeouts.some(e => e.pid === pid) && (m.END ?? 0) !== 1) problems.push(`pid ${pid}: ${m.END ?? 0} END markers, expected 1`);
  }
  if (starts.length < 2) problems.push(`fewer than two probes started (${starts.length})`);
  let active = 0;
  let peak = 0;
  for (const e of events.slice().sort((a, b) => a.ts - b.ts)) {
    if (e.kind === "START") { active++; peak = Math.max(peak, active); }
    else if (e.kind === "END") active--;
  }
  if (peak !== expected) problems.push(`peak concurrency was ${peak}, expected exactly ${expected}`);
  const gaps = starts.slice(1).map((e, i) => e.ts - starts[i].ts);
  return { peak, problems, startGaps: gaps,
    timeline: events.map(e => `${e.kind}${e.detail ? " " + e.detail : ""}@${e.ts}:${e.pid}`).join(" ") };
}
// The test's side of the barrier: the probes are released once two of them
// have started, and never otherwise. Bounded; it stops when the batch is gone.
async function releaseWhenTwoStarted(child, release, boundMs) {
  const started = () => concLines().filter(line => line.startsWith("START ")).length;
  const stopAt = Date.now() + boundMs;
  while (Date.now() < stopAt && started() < 2 && child.exitCode === null) await new Promise(resolve => setTimeout(resolve, 20));
  const released = started() >= 2;
  if (released) fs.writeFileSync(release, "release\n");
  return released;
}
async function runProbes(options) {
  if (fs.existsSync(concLog)) fs.unlinkSync(concLog);
  const release = path.join(root, "conc.release");
  fs.rmSync(release, { force: true });
  const files = ["c1.txt", "c2.txt", "c3.txt", "c4.txt"].map(name => shardFile(name, "CONC_PROBE " + name));
  const child = spawn(process.execPath, [batch, ...files.flatMap(f => ["--prompt-file", f]), "--concurrency", String(options.concurrency)],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false,
      env: cleanEnv({ TMPDIR: archiveTmp, TMP: archiveTmp, TEMP: archiveTmp, ...fixtureEnv("zcode", fakeWrapper), FAKE_STATE_DIR: stateDir,
        FAKE_PID_DIR: pidDir, FAKE_ARGS_DUMP: argsDump, FAKE_CONC_LOG: concLog, FAKE_CONC_RELEASE: release,
        FAKE_CONC_BARRIER_MS: String(options.barrierMs), ZCODE_BATCH_RETRY_MS: "10" }) });
  track(child);
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const terminal = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
  try {
    const released = await releaseWhenTwoStarted(child, release, options.barrierMs + 15000);
    const ended = await terminal;
    return { released, ended, stdout, stderr, release, verdict: assessConcurrency(concLines()) };
  } finally { await stop(child); }
}

test("the concurrency judge rejects what it must reject, and accepts a meeting pair", () => {
  const pair = (a, b, t) => [`START ${a} ${t}`, `START ${b} ${t + 10}`, `RELEASED ${a} ${t + 20}`, `RELEASED ${b} ${t + 21}`,
    `END ${a} ${t + 270}`, `END ${b} ${t + 271}`];
  // Two pairs that met, the second one seconds after the first: a loaded host.
  assert.deepEqual(assessConcurrency([...pair(1, 2, 0), ...pair(3, 4, 2900)]).problems, []);
  // Actual concurrency 1: every probe alone.
  const serial = [1, 2, 3, 4].flatMap((pid, i) => [`START ${pid} ${i * 300}`, `RELEASED ${pid} ${i * 300 + 10}`, `END ${pid} ${i * 300 + 260}`]);
  assert.deepEqual(assessConcurrency(serial).problems, ["peak concurrency was 1, expected exactly 2"]);
  // More parallelism than allowed: three probes at once.
  const crowd = ["START 1 0", "START 2 5", "START 3 10", "RELEASED 1 20", "RELEASED 2 21", "RELEASED 3 22", "END 1 270", "END 2 271", "END 3 272",
    "START 4 300", "RELEASED 4 310", "END 4 560"];
  assert.deepEqual(assessConcurrency(crowd).problems, ["peak concurrency was 3, expected exactly 2"]);
  // A missing END makes the overlap count run over: two findings, both true.
  assert.deepEqual(assessConcurrency([...pair(1, 2, 0).filter(l => !l.startsWith("END 1")), ...pair(3, 4, 500)]).problems,
    ["pid 1: 0 END markers, expected 1", "peak concurrency was 3, expected exactly 2"]);
  // An END without its START is counted as such, not as a negative act.
  assert.deepEqual(assessConcurrency(["START 1 0", "START 2 10", "END 9 20", "END 1 270", "END 2 271"]).problems,
    ["pid 9: 0 START markers, expected 1"]);
  // A malformed marker is named; the judge still says what it saw.
  const malformed = assessConcurrency(["START 1 not-a-number", "BOGUS 2 0"]);
  assert.ok(malformed.problems.some(p => p.startsWith("malformed marker")), malformed.problems.join("; "));
  assert.ok(malformed.problems.some(p => /peak concurrency was 1/.test(p)), malformed.problems.join("; "));
  // A barrier that ran out is named, with its phase and pid.
  assert.deepEqual(assessConcurrency(["START 1 0", "TIMEOUT release 1 30000", "START 2 30100"]).problems,
    ["barrier timed out: release (pid 1)", "pid 2: 0 END markers, expected 1"]);
});
test("actual parallelism never exceeds --concurrency", { timeout: 120000 }, async () => {
  const run = await runProbes({ concurrency: 2, barrierMs: CONC_BARRIER_MS });
  assert.equal(run.released, true, `two probes never started together: ${run.verdict.timeline}`);
  assert.equal(run.ended.code, 0, run.stdout + run.stderr);
  assert.equal(receiptOf({ status: run.ended.code, stdout: run.stdout, stderr: run.stderr }).status, "ok",
    "a probe that hit its barrier fails the batch instead of passing it");
  assert.deepEqual(run.verdict.problems, [], `START gaps ${run.verdict.startGaps.join("/")} ms; ${run.verdict.timeline}`);
});

test("a batch that runs one shard at a time fails the parallelism check by its own barrier", { timeout: 60000 }, async () => {
  // With concurrency 1 the second probe cannot start while the first one
  // waits, so nothing is ever released: the first probe's wait runs out, it
  // marks TIMEOUT and ends with an error receipt, the later probes fail at
  // once, and the judge names the timeout and the peak. Nothing here is
  // waited for beyond the short barrier.
  const run = await runProbes({ concurrency: 1, barrierMs: 500 });
  assert.equal(run.released, false, "two probes never ran at once");
  assert.notEqual(run.ended.code, 0, run.stdout + run.stderr);
  assert.equal(fs.existsSync(run.release), false, "the test released nothing");
  assert.equal(run.verdict.peak, 1, run.verdict.timeline);
  assert.ok(run.verdict.problems.some(p => /^barrier timed out: release \(pid \d+\)$/.test(p)), run.verdict.problems.join("; "));
});

test("a probe whose marker log cannot be written fails explicitly, neither hanging nor passing", { timeout: 30000 }, () => {
  // A directory in the log's place is refused on every write (EISDIR): not
  // one of the transient refusals the probe retries, so it fails at once.
  const dir = path.join(root, "conc-as-directory");
  fs.mkdirSync(dir, { recursive: true });
  const run = spawnSync(process.execPath, [fakeWrapper, "--prompt-file", shardFile("c-direct.txt", "CONC_PROBE direct")], {
    encoding: "utf8", timeout: 20000, windowsHide: true, shell: false,
    env: cleanEnv({ TMPDIR: archiveTmp, TMP: archiveTmp, TEMP: archiveTmp, FAKE_STATE_DIR: stateDir, FAKE_CONC_LOG: dir,
      FAKE_CONC_RELEASE: path.join(root, "never.release"), FAKE_CONC_BARRIER_MS: "500" }),
  });
  assert.notEqual(run.status, 0, "the failure is explicit");
  assert.equal(run.stdout.trim(), "", "no success receipt is produced");
  assert.match(run.stderr, /EISDIR|EPERM|EACCES/);
});
test("Phase 2: archive is exclusive and contains independently bound shard evidence", () => {
  const p = shardFile("phase2-archive.txt", "synthetic success");
  const output = path.join(root, "phase2-receipt.json");
  const run = runBatch(["--prompt-file", p, "--receipt-file", output]);
  const envelope = receiptOf(run);
  assert.equal(run.status, 0);
  const plan = JSON.parse(fs.readFileSync(output + ".shards/plan.json", "utf8"));
  const shard = JSON.parse(fs.readFileSync(output + ".shards/000.json", "utf8"));
  const intent = JSON.parse(fs.readFileSync(output + ".shards/000.started.json", "utf8"));
  assert.equal(plan.shards[0].request_state, "NOT_STARTED");
  assert.equal(intent.request_state, "UNKNOWN");
  assert.equal(shard.attempt_id, plan.shards[0].attempt_id);
  assert.equal(shard.request_sha256, plan.shards[0].request_sha256);
  assert.equal(shard.material_sha256, require("node:crypto").createHash("sha256").update(fs.readFileSync(p)).digest("hex"));
  assert.equal(shard.binding_status, "VERIFIED_LOCAL");
  const raw = fs.readFileSync(path.join(output + ".shards", shard.raw_receipt_file));
  assert.equal(require("node:crypto").createHash("sha256").update(raw).digest("hex"), shard.captured_stdout_sha256);
  assert.equal(JSON.parse(raw).batch_material_sha256, shard.material_sha256);
  const snapshot = fs.readFileSync(path.join(output + ".shards", plan.shards[0].snapshot));
  assert.equal(require("node:crypto").createHash("sha256").update(snapshot).digest("hex"), shard.material_sha256);
  assert.equal(JSON.parse(raw).batch_attempt_id, shard.attempt_id);
  assert.equal(shard.transport_validation, "PASS");
  assert.equal(shard.wrapper_exit_code, 0);
  assert.deepEqual(shard, envelope.shards[0]);
  const again = receiptOf(runBatch(["--prompt-file", p, "--receipt-file", output]));
  assert.equal(again.status, "archive_error");
  assert.equal(fs.readFileSync(path.join(stateDir, "phase2-archive.txt"), "utf8"), "1");
});
test("Phase 2: missing binding and successful JSON followed by abnormal exit cannot PASS", () => {
  for (const [name, marker] of [["p2-unbound.txt", "WRONG_BINDING"], ["p2-exit.txt", "REVIEW_BAD_EXIT"]]) {
    const result = receiptOf(runBatch(["--prompt-file", shardFile(name, marker)]));
    assert.equal(result.shards[0].status, "child_error");
    assert.equal(result.gate, "NOT_EVALUATED");
    assert.equal(result.shards[0].transport_validation, "NOT_EVALUATED");
  }
});
test("Phase 2: supervisor bounds an unresponsive wrapper without replay", { timeout: 16000 }, () => {
  const before = Date.now();
  const result = receiptOf(runBatch(["--prompt-file", shardFile("p2-hang.txt", "HANG_WRAPPER"),
    "--supervisor-timeout-seconds", "1", "--batch-timeout-seconds", "12"]));
  assert.equal(result.shards[0].status, "timeout");
  assert.equal(result.shards[0].supervisor_timeout_origin, "supervisor");
  assert.equal(result.shards[0].request_state, "UNKNOWN");
  assert.equal(result.shards[0].provider_remote_state, "UNKNOWN");
  assert.equal(result.shards[0].retried, false);
  assert.equal(result.gate, "NOT_EVALUATED");
  assert.ok(Date.now() - before < 15000);
  // Entering the escalation branch and what the signal call returned are two
  // facts, and neither is a cleaned tree: the outcome is stated, the tree
  // stays UNKNOWN and the shard's cleanup stays unconfirmed.
  assert.equal(result.shards[0].supervisor_force_attempted, true);
  assert.match(result.shards[0].supervisor_force_outcome,
    /^(taskkill (exit \d+|started; exit not observed)|process group SIGKILL accepted)$/,
    `unexpected force outcome: ${result.shards[0].supervisor_force_outcome}`);
  assert.equal(result.shards[0].supervisor_tree_cleanup, "UNKNOWN");
  assert.equal(result.shards[0].local_cleanup, "unconfirmed");
});
test("Phase 2: a normal end never escalates and reports no force", () => {
  const result = receiptOf(runBatch(["--prompt-file", shardFile("p2-calm.txt", "REVIEW_PASS calm"),
    "--mode", "review", "--evidence-ids-file", idsFile]));
  assert.equal(result.gate, "PASS");
  assert.equal(result.shards[0].status, "ok");
  assert.equal(result.shards[0].local_cleanup, "confirmed");
  assert.equal(result.shards[0].supervisor_force_attempted, false);
  assert.equal(result.shards[0].supervisor_force_outcome, "not_attempted");
});
test("Phase 2: a taskkill.exe that cannot be started is recorded by its error code alone, never as started",
  { skip: process.platform !== "win32" && "native Windows taskkill branch", timeout: 60000 }, () => {
    // A hanging wrapper brings the batch to the escalation. A preload makes
    // the one spawn of taskkill.exe throw synchronously, as a failed process
    // creation can; everything else in the batch is the real code. The record
    // must then say "error <code>" and not also "started" (V2.2.3).
    const stub = path.join(root, "throw-on-taskkill.cjs");
    fs.writeFileSync(stub, `"use strict";
const cp = require("node:child_process"), real = cp.spawn;
cp.spawn = function (file, args, options) {
  if (String(file).toLowerCase().endsWith("\\\\taskkill.exe")) throw Object.assign(new Error("stubbed"), { code: "ESTUB" });
  return real.call(this, file, args, options);
};`);
  const run = spawnSync(process.execPath, ["--require", stub, batch, "--prompt-file", shardFile("p2-no-taskkill.txt", "HANG_WRAPPER"),
    "--supervisor-timeout-seconds", "1", "--batch-timeout-seconds", "12"], {
    encoding: "utf8", windowsHide: true, shell: false, timeout: 45000,
    env: cleanEnv({ TMPDIR: archiveTmp, TMP: archiveTmp, TEMP: archiveTmp, ...fixtureEnv("zcode", fakeWrapper), FAKE_STATE_DIR: stateDir,
      FAKE_PID_DIR: pidDir, ZCODE_BATCH_RETRY_MS: "10" }),
  });
  const shard = receiptOf(run).shards[0];
  assert.equal(shard.status, "timeout");
  assert.equal(shard.supervisor_force_attempted, true, "the escalation branch was entered");
  // Nothing could signal the tree, so the batch ended the attempt itself at
  // its hard deadline: that kill is the only other statement allowed.
  assert.match(shard.supervisor_force_outcome, /^taskkill error ESTUB(; SIGKILL (accepted|not accepted))?$/,
    `one statement about the tool: ${shard.supervisor_force_outcome}`);
  assert.equal(shard.supervisor_force_outcome.includes("started"), false);
  assert.equal(shard.supervisor_tree_cleanup, "UNKNOWN");
  assert.equal(shard.local_cleanup, "unconfirmed");
  assert.ok(shard.supervisor_cleanup_ms >= 7800 && shard.supervisor_cleanup_ms < 15000,
    `hard deadline honoured: cleanup took ${shard.supervisor_cleanup_ms} ms`);
});
// An unresolvable taskkill.exe cannot be staged natively for a batch process:
// Node itself refuses to start when %SystemRoot% is not the real Windows
// directory (ncrypto::CSPRNG assertion), and on a healthy host the tool exists
// below the real one. That branch stays "reported, never silent" and is
// covered by the unit tests of the resolver; the source guard in
// zcode-mmx-review keeps the bare name out of every production script.
test("Phase 2: batch budget prevents new shard launch after expiration", { timeout: 16000 }, () => {
  const files = [shardFile("p2-first.txt", "HANG_WRAPPER"), shardFile("p2-queued.txt", "never launched")];
  const result = receiptOf(runBatch([...files.flatMap(f => ["--prompt-file", f]), "--concurrency", "1",
    "--supervisor-timeout-seconds", "12", "--batch-timeout-seconds", "1"]));
  assert.equal(result.status, "timeout");
  assert.equal(result.shards[0].request_state, "UNKNOWN");
  assert.equal(result.shards[1].request_state, "NOT_STARTED");
  assert.equal(fs.existsSync(path.join(stateDir, "p2-queued.txt")), false);
});
test("Phase 2: inherited pipe cannot keep the supervisor waiting for close", { timeout: 16000 }, () => {
  const result = receiptOf(runBatch(["--prompt-file", shardFile("p2-pipe.txt", "PIPE_HOLDER"),
    "--supervisor-timeout-seconds", "1", "--batch-timeout-seconds", "12"]));
  assert.equal(result.shards[0].status, "timeout");
  assert.equal(result.shards[0].wrapper_exit_observed, true);
  assert.equal(result.shards[0].wrapper_close_observed, false);
  assert.equal(result.shards[0].supervisor_tree_cleanup, "UNKNOWN");
  assert.equal(result.gate, "NOT_EVALUATED");
});
test("Phase 2: repeated cancellation preserves completed evidence and prevents queued work",
  { skip: process.platform === "win32" && "POSIX signal fixture; native Windows marker/console test pending", timeout: 20000 }, async () => {
  const a = shardFile("p2-cancel-a.txt", "completed");
  const b = shardFile("p2-cancel-b.txt", "HANG_WRAPPER");
  const c = shardFile("p2-cancel-c.txt", "queued");
  const output = path.join(root, "p2-cancel.json");
  const child = spawn(process.execPath, [batch, "--prompt-file", a, "--prompt-file", b, "--prompt-file", c,
    "--concurrency", "1", "--receipt-file", output], { stdio: ["ignore","pipe","pipe"],
    env: cleanEnv({ ...fixtureEnv("zcode", fakeWrapper), FAKE_STATE_DIR: stateDir,
      FAKE_PID_DIR: pidDir, TMPDIR: archiveTmp, TMP: archiveTmp, TEMP: archiveTmp }) });
  track(child);
  let stdout = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  const terminal = new Promise(resolve => child.once("close", (code, signal) => resolve({code, signal})));
  try {
    for (let i=0; i<200 && !(fs.existsSync(output+".shards/000.json") && fs.existsSync(path.join(stateDir,"p2-cancel-b.txt"))); i++)
      await new Promise(resolve=>setTimeout(resolve,25));
    assert.ok(fs.existsSync(output+".shards/000.json"));
    assert.ok(fs.existsSync(path.join(stateDir,"p2-cancel-b.txt")));
    const first = JSON.parse(fs.readFileSync(output+".shards/000.json","utf8"));
    assert.equal(first.transport_validation,"PASS");
    child.kill("SIGTERM"); child.kill("SIGTERM");
    const ended = await terminal;
    assert.equal(ended.code,1);
    const receipt = JSON.parse(stdout);
    assert.equal(receipt.status,"cancelled");
    assert.deepEqual(receipt.shards[0],first);
    assert.equal(receipt.shards[1].request_state,"UNKNOWN");
    assert.equal(receipt.shards[2].request_state,"NOT_STARTED");
    assert.equal(fs.existsSync(path.join(stateDir,"p2-cancel-c.txt")),false);
  } finally { await stop(child); }
});

test("Phase 2: contradictory CLI signal or missing truncation is rejected", () => {
  for (const marker of ["BAD_CLI_SIGNAL","MISSING_TRUNCATED"]) {
    const result = receiptOf(runBatch(["--prompt-file", shardFile("p2-"+marker+".txt", marker)]));
    assert.equal(result.shards[0].status,"child_error");
    assert.equal(result.shards[0].transport_validation,"NOT_EVALUATED");
    assert.equal(result.gate,"NOT_EVALUATED");
  }
});
test("Phase 2: success JSON followed by actual signal exit cannot pass",
  { skip: process.platform === "win32" && "POSIX signal fixture; native Windows verification pending" }, () => {
  const result = receiptOf(runBatch(["--prompt-file", shardFile("p2-signal.txt","OK_SIGNAL_EXIT")]));
  assert.equal(result.shards[0].status,"child_error");
  assert.equal(result.shards[0].wrapper_signal,"SIGTERM");
  assert.equal(result.gate,"NOT_EVALUATED");
});
test("Phase 2: partially captured oversized chunk fails closed", () => {
  const result = receiptOf(runBatch(["--prompt-file", shardFile("p2-overflow.txt","OUTPUT_OVERFLOW")]));
  assert.equal(result.shards[0].status,"child_error");
  assert.equal(result.shards[0].capture_truncated,true);
  assert.equal(result.gate,"NOT_EVALUATED");
});
test("Phase 2: abrupt batch crash leaves completed shard and unknown intent",
  { skip: process.platform === "win32" && "POSIX crash fixture; native Windows verification pending", timeout: 12000 }, async () => {
  const a = shardFile("p2-crash-a.txt","completed");
  const b = shardFile("p2-crash-b.txt","CRASH_HOLD");
  const c = shardFile("p2-crash-c.txt","queued");
  const output = path.join(root,"p2-crash.json");
  const child = spawn(process.execPath,[batch,"--prompt-file",a,"--prompt-file",b,"--prompt-file",c,
    "--concurrency","1","--receipt-file",output], {stdio:["ignore","pipe","pipe"],
    env:cleanEnv({ ...fixtureEnv("zcode", fakeWrapper), FAKE_STATE_DIR:stateDir,
      FAKE_PID_DIR:pidDir,TMPDIR:archiveTmp,TMP:archiveTmp,TEMP:archiveTmp })});
  track(child);
  child.stdout.resume(); child.stderr.resume();
  const terminal = new Promise(resolve=>child.once("close",(code,signal)=>resolve({code,signal})));
  try {
    for(let i=0;i<200 && !(fs.existsSync(output+".shards/000.json") &&
      fs.existsSync(path.join(stateDir,"p2-crash-b.txt")));i++) await new Promise(resolve=>setTimeout(resolve,25));
    assert.ok(fs.existsSync(output+".shards/000.json"));
    assert.ok(fs.existsSync(path.join(stateDir,"p2-crash-b.txt")));
    child.kill("SIGKILL");
    assert.equal((await terminal).signal,"SIGKILL");
    const first=JSON.parse(fs.readFileSync(output+".shards/000.json","utf8"));
    const raw=fs.readFileSync(path.join(output+".shards",first.raw_receipt_file));
    assert.equal(require("node:crypto").createHash("sha256").update(raw).digest("hex"),first.captured_stdout_sha256);
    assert.equal(first.transport_validation,"PASS");
    assert.equal(JSON.parse(fs.readFileSync(output+".shards/001.started.json","utf8")).request_state,"UNKNOWN");
    assert.equal(fs.existsSync(output+".shards/001.json"),false);
    assert.equal(fs.existsSync(output+".shards/002.started.json"),false);
    assert.equal(fs.existsSync(path.join(stateDir,"p2-crash-c.txt")),false);
    // The finite synthetic wrapper has no descendants, no provider request and
    // exits by itself after 2.5s; give it time before removing fixture paths.
    await new Promise(resolve=>setTimeout(resolve,2700));
  } finally { await stop(child); }
});

// ---------------------------------------------------------------------------
// V2.2.1 D1: the ZCode wrapper's own cleanup report (cleanup_confirmed with
// cleanup_scope) decides whether the local cleanup counts as confirmed. Only
// an explicit true with a known scope is evidence; a shard with unconfirmed
// cleanup is never followed by a new launch.
// ---------------------------------------------------------------------------

const unconfirmed = ["CLEANUP_FALSE", "CLEANUP_NULL", "CLEANUP_TYPE", "CLEANUP_MISSING",
  "CLEANUP_SCOPE_MISSING", "CLEANUP_SCOPE_UNKNOWN", "CLEANUP_SCOPE_DESC_UNVERIFIED"];
for (const marker of unconfirmed) test(`V2.2.1 D1: ${marker} is unconfirmed and stops later shards`, () => {
  const a = shardFile(`d1-${marker}-a.txt`, marker), b = shardFile(`d1-${marker}-b.txt`, "completed");
  const result = receiptOf(runBatch(["--prompt-file", a, "--prompt-file", b]));
  assert.equal(result.shards[0].local_cleanup, "unconfirmed");
  assert.equal(result.shards[0].lifecycle_validation, "NOT_EVALUATED");
  assert.equal(result.lifecycle_gate, "NOT_EVALUATED");
  assert.equal(result.batch.halted, "cleanup_unconfirmed");
  assert.equal(result.shards[1].status, "not_started");
  assert.equal(result.shards[1].not_started_reason, "cleanup_unconfirmed");
  assert.equal(fs.existsSync(path.join(stateDir, `d1-${marker}-b.txt`)), false, "the later shard must not start");
});

test("V2.2.1 D1: a business failure with confirmed cleanup does not stop later shards", () => {
  const a = shardFile("d1-business-a.txt", "BUSINESS_CLEANED"), b = shardFile("d1-business-b.txt", "completed");
  const result = receiptOf(runBatch(["--prompt-file", a, "--prompt-file", b]));
  assert.equal(result.shards[0].status, "cli_error");
  assert.equal(result.shards[0].local_cleanup, "confirmed");
  assert.equal(result.shards[1].status, "ok");
  assert.equal(result.batch.halted, null);
  assert.equal(fs.existsSync(path.join(stateDir, "d1-business-b.txt")), true, "the later shard keeps running");
});

test("V2.2.1 D1: a PASS vote needs a known cleanup scope", () => {
  const result = receiptOf(runBatch(["--prompt-file", shardFile("d1-vote-a.txt", "REVIEW_CLEANUP_SCOPE_MISSING"),
    "--mode", "review", "--evidence-ids-file", idsFile]));
  assert.equal(result.gate, "NOT_EVALUATED");
  assert.equal(result.batch.review_not_evaluated, 1);
});
