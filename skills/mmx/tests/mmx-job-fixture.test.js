"use strict";
// W2: lifecycle of the pinned durable fixture with a controlled stdin. The
// fixture writes its receipt when the simulated transport time has elapsed
// AND the EOF the batch normally sends has been observed, or after a bounded
// 2 s grace. The receipt must be emitted exactly once and be followed by a
// prompt exit in every ordering, including a stdin that never ends: the batch
// waits for close, so a lingering grace timer or an open stdin handle used to
// cost ~2 s per shard or to hang the fixture. Only the pinned fixture is
// spawned here: no CLI, network or batch is involved, and the batch itself
// starts it with stdin ignored.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { cleanEnv } = require("./support/env.js");
const { track, teardown } = require("./support/teardown.js");

const FIXTURE = path.resolve(__dirname, "../scripts/mmx-job-fixture.js");
const PROFILE = path.resolve(__dirname, "../profiles/local.json");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "mmx-job-fixture-"));
after(async () => {
  try { await teardown(); }
  finally { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }
});
// A regression bound, not a timing contract. The observation on the Windows
// host is 40-65 ms from receipt to exit (41 ms with a never-ended stdin);
// that number is not asserted. What must not come back is a receipt followed
// by the rest of the 2 s grace (~2000 ms), or no exit at all.
const RECEIPT_TO_EXIT_MAX_MS = 1000;
const WATCHDOG_MS = 12000;

function run(name, { delayMs, eofAfterMs = null, prompt = "SYNTHETIC REQUEST A\n" }) {
  return new Promise(resolve => {
    const dir = fs.mkdtempSync(path.join(root, name + "-"));
    const promptFile = path.join(dir, "prompt.txt"); fs.writeFileSync(promptFile, prompt);
    const t0 = performance.now(); const at = () => Math.round(performance.now() - t0);
    const seen = { exit: null, close: null, receiptAt: null, eof: null, killed: false };
    let stdout = "", stderr = "";
    const child = spawn(process.execPath, [FIXTURE, "--prompt-file", promptFile, "--profile-file", PROFILE],
      { stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true,
        env: cleanEnv({ MMX_DURABLE_FIXTURE_DELAY_MS: String(delayMs), ZMX_BATCH_ATTEMPT_ID: "synthetic-attempt" }) });
    track(child);
    child.stdout.on("data", chunk => { if (seen.receiptAt === null) seen.receiptAt = at(); stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const eofTimer = eofAfterMs === null ? null : setTimeout(() => { seen.eof = at(); child.stdin.end(); }, eofAfterMs);
    const watchdog = setTimeout(() => { seen.killed = true; try { child.kill("SIGKILL"); } catch {} }, WATCHDOG_MS);
    child.once("exit", code => { seen.exit = at(); seen.code = code; });
    child.once("close", (code, signal) => {
      seen.close = at(); seen.signal = signal;
      clearTimeout(watchdog); if (eofTimer) clearTimeout(eofTimer);
      child.stdin.destroy();
      let receipt = null; try { receipt = JSON.parse(stdout); } catch {}
      const lines = stdout.split("\n").filter(Boolean);
      resolve({ name, delayMs, eofAfterMs, stderr, receipt, ...seen,
        receipt_count: lines.length, stdout_complete: lines.length === 1 && stdout.endsWith("\n") && receipt !== null });
    });
  });
}

// Common lifecycle facts: the parent observed exit and close, exactly one
// complete receipt line, the expected exit code, and a prompt exit after the
// receipt. Returns the measured receipt-to-exit distance.
function assertLifecycle(t, r, { code = 0 } = {}) {
  assert.equal(r.killed, false, `${r.name}: the fixture did not exit by itself: ${JSON.stringify(r)}`);
  assert.notEqual(r.exit, null, `${r.name}: the parent did not observe exit`);
  assert.notEqual(r.close, null, `${r.name}: the parent did not observe close`);
  assert.equal(r.receipt_count, 1, `${r.name}: exactly one receipt`);
  assert.equal(r.stdout_complete, true, `${r.name}: stdout is one complete JSON line`);
  assert.equal(r.code, code, `${r.name}: exit code`);
  assert.equal(r.signal, null);
  assert.equal(r.receipt.batch_attempt_id, "synthetic-attempt");
  assert.equal(r.stderr, "", "a lifecycle case writes no diagnostics");
  const gap = r.exit - r.receiptAt;
  t.diagnostic(`${r.name}: receipts=${r.receipt_count} exit=${r.exit} close=${r.close} receipt_at=${r.receiptAt} eof=${r.eof} ` +
    `fixture_stdin_ended=${r.receipt.fixture_stdin_ended} exit_code=${r.code} receipt_to_exit_ms=${gap}`);
  assert.ok(gap >= 0 && gap < RECEIPT_TO_EXIT_MAX_MS,
    `${r.name}: receipt-to-exit ${gap} ms is a lingering grace timer, not a prompt exit`);
  return gap;
}

test("W2: EOF before the delay - the receipt waits for the delay and records the EOF", async t => {
  const r = await run("eof-before-delay", { delayMs: 800, eofAfterMs: 0 });
  assertLifecycle(t, r);
  assert.equal(r.receipt.fixture_stdin_ended, true);
  assert.ok(r.receiptAt >= r.delayMs, `the simulated transport time is honoured: receipt at ${r.receiptAt} ms`);
  assert.equal(r.receipt.status, "ok");
});

test("W2: EOF within the grace - the receipt follows the EOF without waiting for the grace", async t => {
  const r = await run("eof-within-grace", { delayMs: 100, eofAfterMs: 600 });
  assertLifecycle(t, r);
  assert.equal(r.receipt.fixture_stdin_ended, true);
  assert.ok(r.receiptAt >= r.eof, "the receipt follows the EOF");
});

test("W2: stdin never closed - the receipt is emitted after the grace and the process still exits", async t => {
  const r = await run("stdin-never-closed", { delayMs: 100, eofAfterMs: null });
  assertLifecycle(t, r);
  assert.equal(r.eof, null, "the parent never ended stdin");
  assert.equal(r.receipt.fixture_stdin_ended, false, "an EOF that never came is reported as such");
  assert.ok(r.receiptAt >= r.delayMs + 1900, `the bounded grace precedes the receipt: ${r.receiptAt} ms`);
});

test("W2: EOF and grace nearly simultaneous - one receipt and a prompt exit either way", async t => {
  // Which of the two fires first is a race by construction and both orders
  // are valid; the receipt count, the exit and the recorded flag decide.
  const r = await run("eof-near-grace", { delayMs: 100, eofAfterMs: 2080 });
  assertLifecycle(t, r);
  assert.ok([true, false].includes(r.receipt.fixture_stdin_ended));
});

test("W2: transport failure - the same lifecycle with an error receipt and exit code 1", async t => {
  const r = await run("transport-failure", { delayMs: 100, eofAfterMs: 0, prompt: "FIXTURE_TRANSPORT_FAIL synthetic\n" });
  assertLifecycle(t, r, { code: 1 });
  assert.equal(r.receipt.status, "api_error");
  assert.equal(r.receipt.exit_code, 1);
});
