require("./support/env.js");

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { currentArchive, currentShardedArchive, pinArchive, snapshot, json, write } = require("./fixtures/real-archive.js");
const { buildRunPacket, verifyReviewArchive } = require("../scripts/review-run.js");
const judge = require.resolve("./release/probe-judge.js");
const { judgeProbe } = require(judge);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "probe-judge-"));
const all = ["AC-1", "AC-2", "AC-3"];
let serial = 0;

function packet(count = 3, size = 24577) {
  const input = { facts: [{ id: "F1", text: "private-material 字节" }] };
  if (count) input.goal = { request: "Check text", acceptance: Array.from({ length: count }, (_, i) => "Check " + i) };
  const bytes = () => Buffer.from(JSON.stringify(input));
  input.facts[0].text += "x".repeat(size - Buffer.byteLength(buildRunPacket(bytes()).prompt));
  return bytes();
}
function archive(overrides, bytes = packet()) {
  const out = path.join(root, "run-" + serial++);
  currentArchive(out, bytes, overrides);
  return out;
}
function invoke(status, ...args) {
  const child = spawnSync(process.execPath, [judge, ...args], { encoding: "utf8", timeout: 30000 });
  assert.ifError(child.error);
  assert.equal(child.status, status, child.stderr + child.stdout);
  assert.equal(child.stderr, "");
  assert.match(child.stdout, /^[^\r\n]+\n$/);
  assert.doesNotMatch(child.stdout, /private-review|private-material|probe-judge-|Checked:|evidence_refs/);
  const report = JSON.parse(child.stdout);
  assert.equal(report.exit_code, status);
  assert.equal(report.verdict, ["PASS", "FAIL", "ERROR"][status]);
  return report;
}
function finding(kind, id) {
  return { kind, severity: "P1", title: "private-review", condition: "Observed text", impact: "Blocked",
    recommendation: "Supply evidence", evidence_refs: [id] };
}

test("a probe one byte over the old limit passes without disclosing or changing the archive", () => {
  const dir = archive({ zcode: { review: { summary: "Checked: AC-1, AC-2, AC-3; Not checkable: none.\nprivate-review" } },
    mmx: { receipt: { elapsed_ms: 2500 } } });
  const before = snapshot(dir);
  const report = invoke(0, dir);
  assert.deepEqual(snapshot(dir), before);
  assert.equal(report.prompt_bytes, 24577);
  assert.equal(report.budget_bytes, json(path.join(dir, "request.json")).planning.attachment_budget_bytes);
  assert.deepEqual(report.delivery.zcode, { pass: true, seconds: 1, input_tokens: null,
    stop_reason: "stop", status: "ok", reason: null, model: "GLM-5.4" });
  assert.equal(report.delivery.mmx.seconds, 2.5);
  assert.equal(report.delivery.mmx.input_tokens, 12);
  for (const side of ["zcode", "mmx"]) {
    assert.equal(report.structure[side].pass, true);
    assert.deepEqual(report.structure[side].acceptance, { checked: all, declared_gaps: [], missing: [] });
    assert.equal(report.decision[side].gate, "PASS");
  }
  assert.equal(report.decision.round_status, "COMPLETED");
  assert.equal(report.decision.review_gate, "PASS");
});

test("input token counts include reported cache usage and never affect the verdict", () => {
  for (const [usage, receipt, zcode, mmx] of [
    [{ inputTokens: 1200 }, { input_tokens: 100, cache_read_input_tokens: 800, cache_creation_input_tokens: 250 }, 1200, 1150],
    [{ inputTokens: 0 }, { input_tokens: null, cache_read_input_tokens: 32, cache_creation_input_tokens: 1.5 }, 0, 32],
    [null, { input_tokens: "12" }, null, null],
  ]) {
    const report = judgeProbe(archive({ zcode: { receipt: { usage } }, mmx: { receipt } }));
    assert.equal(report.verdict, "PASS");
    assert.equal(report.delivery.zcode.input_tokens, zcode);
    assert.equal(report.delivery.mmx.input_tokens, mmx);
  }
});

test("registered gaps on one or both sides and a defect affect only the recorded decision", () => {
  const gap = separator => ({ review: { summary: "Checked: AC-1, AC-2" + separator + "Not checkable: AC-3.",
    findings: [finding("evidence_gap", "AC-3")] } });
  const zcode = gap("; ");
  for (const mmx of [undefined, gap("\r\n")]) {
    const report = judgeProbe(archive({ zcode, mmx }));
    assert.equal(report.verdict, "PASS");
    assert.equal(report.decision.review_gate, "NOT_EVALUATED");
    assert.equal(report.decision.zcode.gate, "NOT_EVALUATED");
    assert.equal(report.decision.mmx.gate, mmx ? "NOT_EVALUATED" : "PASS");
    assert.deepEqual(report.structure.zcode.acceptance, { checked: ["AC-1", "AC-2"], declared_gaps: ["AC-3"], missing: [] });
  }
  const fail = invoke(0, archive({ mmx: { review: { findings: [finding("confirmed_defect", "AC-2")] } } }));
  assert.equal(fail.decision.mmx.gate, "FAIL");
  assert.equal(fail.decision.review_gate, "FAIL");
});

test("a timeout, truncation or invalid review fails delivery without evaluating structure", () => {
  for (const [patch, reason] of [
    [{ execution: { state: "timed_out", exit_code: null }, receipt: null }, "execution:timed_out"],
    [{ receipt: { truncated: true, complete: false, stop_reason: "max_tokens" } }, "receipt:common_checks_failed"],
    [{ receipt: { text: JSON.stringify({ version: "private-review", summary: "private-review", findings: [] }) } }, "receipt:review_schema"],
  ]) {
    const report = invoke(1, archive({ mmx: patch }));
    assert.equal(report.delivery.mmx.reason, reason);
    assert.equal(report.delivery.mmx.pass, false);
    assert.equal(report.structure.mmx.evaluated, false);
    assert.equal(report.structure.mmx.pass, false);
    assert.equal(report.structure.zcode.pass, true);
  }
});

test("model checks happen after delivery and use the actual receipt text even for ineligible votes", () => {
  const report = judgeProbe(archive({ mmx: { receipt: { model: "MiniMax-M2" } } }));
  assert.equal(report.verdict, "FAIL");
  assert.equal(report.delivery.mmx.reason, "receipt:model_policy_mismatch");
  assert.equal(report.delivery.mmx.pass, true);
  assert.equal(report.structure.mmx.evaluated, true);
  assert.equal(report.structure.mmx.pass, false);
  assert.equal(report.structure.mmx.model_matches, false);
  assert.deepEqual(report.structure.mmx.acceptance.checked, all);
  const override = judgeProbe(archive({ zcode: { receipt: { requested_reasoning_level: "low" } } }));
  assert.equal(override.delivery.zcode.reason, "receipt:model_override_mismatch");
  assert.equal(override.delivery.zcode.pass, true);
});

test("only the Checked line and specifically referenced Not checkable criteria count", () => {
  for (const [summary, findings] of [
    ["Checked: AC-1 AC-2; Not checkable: none.\nMore notes AC-3", []],
    ["Checked: AC-1 AC-2; Not checkable: AC-3", []],
    ["Checked: AC-1 AC-2\nNot checkable: AC-3", [finding("evidence_gap", "AC-1")]],
    ["Checked: AC-1 AC-2; Not checkable: AC-3", [finding("confirmed_defect", "AC-3")]],
  ]) {
    const report = judgeProbe(archive({ zcode: { review: { summary, findings } } }));
    assert.equal(report.verdict, "FAIL");
    assert.equal(report.delivery.zcode.pass, true);
    assert.deepEqual(report.structure.zcode.acceptance.missing, ["AC-3"]);
  }
  const prefix = judgeProbe(archive({ mmx: { review: { summary: "Note: Checked: AC-1, AC-2, AC-3" } } }));
  assert.equal(prefix.verdict, "FAIL");
  assert.equal(prefix.structure.mmx.checked_prefix, false);
});

test("the Checked prefix is required even when every criterion has a registered gap", () => {
  const review = { summary: "Not checkable: AC-1, AC-2, AC-3", findings: all.map(id => finding("evidence_gap", id)) };
  const report = judgeProbe(archive({ mmx: { review } }));
  assert.equal(report.verdict, "FAIL");
  assert.equal(report.structure.mmx.pass, false);
  assert.equal(report.structure.mmx.checked_prefix, false);
  assert.deepEqual(report.structure.mmx.acceptance, { checked: [], declared_gaps: all, missing: [] });
});

test("ranges require full AC identifiers at both ends and never match decimal prefixes", () => {
  for (const separator of [" through ", " to ", " 至 ", " 到 ", "-", "–", "—", "~", "～", "…", "..", "..."]) {
    const report = judgeProbe(archive({ mmx: { review: { summary: "Checked: AC-1" + separator + "AC-7" } } }, packet(7)));
    assert.equal(report.verdict, "PASS", separator);
    assert.equal(report.structure.mmx.acceptance.checked.length, 7);
  }
  const short = judgeProbe(archive({ mmx: { review: { summary: "Checked: AC-1 - 3 处问题" } } }));
  assert.equal(short.verdict, "FAIL");
  assert.deepEqual(short.structure.mmx.acceptance.missing, ["AC-2", "AC-3"]);
  const report = judgeProbe(archive({ zcode: { review: { summary: "Checked: AC-10 AC-11 AC-12" } } }, packet(12)));
  assert.equal(report.verdict, "FAIL");
  assert.deepEqual(report.structure.zcode.acceptance.checked, ["AC-10", "AC-11", "AC-12"]);
  assert.ok(report.structure.zcode.acceptance.missing.includes("AC-1"));
});

test("bad arguments, missing or linked directories, small prompts and absent acceptance are errors", () => {
  const dir = archive(), link = path.join(root, "linked");
  fs.symlinkSync(dir, link, process.platform === "win32" ? "junction" : "dir");
  for (const args of [[], [dir, dir]]) assert.equal(invoke(2, ...args).error, "expected one absolute run directory");
  assert.equal(invoke(2, "relative").error, "expected an absolute run directory");
  assert.equal(invoke(2, path.join(root, "absent")).error, "archive unavailable or unreadable");
  for (const file of [path.join(dir, "packet.json"), link + path.sep]) {
    assert.equal(invoke(2, file).error, "expected a directory without a symlink");
  }
  assert.equal(invoke(2, archive({}, packet(3, 24576))).error, "prompt must exceed 24 KiB");
  assert.equal(invoke(2, archive({}, packet(0))).error, "expected goal.acceptance");
});

test("corrupt, mismatched, drifted and compatible archives cannot establish capacity", () => {
  const corrupt = archive(), mismatch = archive(), drift = archive(), compatible = archive();
  fs.appendFileSync(path.join(corrupt, "prompt.txt"), "changed");
  const request = path.join(mismatch, "request.json"), manifest = path.join(mismatch, "record-manifest.json");
  const records = json(manifest);
  records.files["request.json"] = write(request, { ...json(request), planning: null });
  write(manifest, records);
  pinArchive(drift, "0.5.1", "0".repeat(64));
  pinArchive(compatible, "0.5.1");
  assert.equal(verifyReviewArchive(mismatch).replay, "mismatch");
  assert.equal(verifyReviewArchive(drift).replay, "version_drift");
  assert.equal(verifyReviewArchive(compatible).compatible_entry_version, "0.5.1");
  for (const dir of [corrupt, mismatch, drift]) {
    assert.equal(invoke(2, dir).error, "expected an intact real archive with matching replay");
  }
  assert.equal(invoke(2, compatible).error, "use the entry that wrote this archive");
});

test("matching fixture and sharded replays are not single real probes", async t => {
  const out = path.join(root, "fixture"), input = path.join(root, "packet.json");
  fs.writeFileSync(input, packet());
  const child = spawnSync(process.execPath, [require.resolve("../scripts/review-run.js"), "run",
    "--backend", "fixture", "--scenario", "both-pass", "--packet", input, "--out", out], { encoding: "utf8", timeout: 30000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(verifyReviewArchive(out).replay, "match");
  assert.equal(invoke(2, out).error, "expected an intact real archive with matching replay");
  const sharded = path.join(root, "sharded");
  await currentShardedArchive(t, sharded);
  assert.equal(verifyReviewArchive(sharded).replay, "match");
  assert.equal(invoke(2, sharded).error, "expected a single request");
});
