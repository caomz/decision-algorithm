require("./support/env.js");

const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { gzipSync } = require("node:zlib");
const { ENTRY_SHA256 } = require("../../zcode/scripts/request-budget.js");

// The shard writer captures its own ps probe when loading review-run.js.
const probe = mock.method(cp, "spawnSync", file => {
  assert.equal(file, "/bin/ps");
  return { status: 1 };
});
const { currentArchive, currentShardedArchive, pinArchive, digest, json, write, snapshot } = require("./fixtures/real-archive.js");
const script = require.resolve("../scripts/review-ledger.js");
const { collect, summarize, render, classifySide, FAILURES } = require(script);
probe.mock.restore();

const root = () => fs.mkdtempSync(path.join(os.tmpdir(), "ledger-"));
const native_entries = { zcode: ENTRY_SHA256 };
const packet = name => Buffer.from(JSON.stringify({ facts: [{ id: "F1", text: "private-material " + name }] }));
const preflight = { status: "preflight_failed", round_status: "NOT_EVALUATED", reason: "release_changed", material_kind: "plan" };
const timeout = { execution: { state: "timed_out", exit_code: null }, receipt: null };
const finding = (kind, id) => ({ kind, severity: "P1", title: "private-review", condition: "Observed text",
  impact: "Blocked", recommendation: "Supply evidence", evidence_refs: [id] });
const total = counts => Object.values(counts).reduce((sum, n) => sum + n, 0);
const byName = rows => Object.fromEntries(rows.map(row => [path.basename(row.dir), row]));

function archive(base, name, overrides = {}) {
  const dir = path.join(base, name);
  currentArchive(dir, packet(name), { native_entries, ...overrides });
  return dir;
}

function marker(base, name, file, data) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  write(path.join(dir, file), data);
  return dir;
}

function pending(base, name, pid, started_at, process_start) {
  const dir = marker(base, name, "request.json", { backend: "real", packet_sha256: name, native_entries });
  write(path.join(dir, "owner.json"), { pid, started_at, process_start });
  return dir;
}

function reseal(dir, name, data) {
  const file = path.join(dir, "record-manifest.json");
  const manifest = json(file);
  manifest.files[name] = write(path.join(dir, name), data);
  write(file, manifest);
}

function cli(code, ...args) {
  const child = cp.spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 15000 });
  assert.ifError(child.error);
  assert.equal(child.status, code, child.stderr);
  if (code === 0) assert.equal(child.stderr, "");
  else assert.equal(child.stdout, "");
  assert.doesNotMatch(child.stdout + child.stderr, /private-(review|material)|Checked:|evidence_refs|findings|prompt_file_b64/);
  return code === 0 ? child.stdout : child.stderr;
}

test("side classification is ordered and covers current and legacy receipt markers", () => {
  const cases = [
    ["timeout", { state: "timed_out", signal: "SIGTERM" }, { status: "api_error" }],
    ["cancelled", { state: "cancelled", signal: "SIGTERM" }, null],
    ["cancelled", { state: "not_started" }, {}],
    ["other", { state: "spawn_error", signal: "SIGKILL" }, null],
    ["host_killed", { signal: "SIGKILL" }, null],
    ["invalid_review", {}, null, "receipt:model_policy_mismatch"],
    ["invalid_review", {}, []],
    ["model_drift", {}, { truncated: true }, "receipt:model_policy_mismatch"],
    ["model_drift", {}, {}, "receipt:model_override_mismatch"],
    ["model_drift", {}, { status: "model_override_not_applied" }],
    ["output_truncated", {}, { truncated: true, status: "timeout" }],
    ["output_truncated", {}, { status: "thinking_budget_exhausted" }],
    ["output_truncated", {}, {}, "receipt:stop_reason:max_tokens"],
    ["output_truncated", {}, {}, "receipt:stop_reason:length"],
    ["timeout", {}, { status: "timeout" }],
    ["cancelled", {}, { status: "cancelled" }],
    ["stream_capped", {}, { status: "output_limit" }],
    ["io_error", {}, { status: "io_error" }],
    ["io_error", {}, { status: "capture_error" }],
    ...["quota_error", "api_error", "auth_error"].map(status => ["provider_error", {}, { status }]),
    ...["review_schema_mismatch", "schema_mismatch", "invalid_json", "empty_stdout", "incomplete"]
      .map(status => ["invalid_review", {}, { status, http_status: 409 }]),
    ...[{ provider_failure: { http_status: 400 } }, { provider_failure: { provider_error_code: 0 } },
      { http_status: 502 }, { stream_error_detail: "private-review" },
      ...["connect", "await_response_headers", "read_response_body"].map(stage => ({ transport_diagnostic: { stage } }))]
      .map(evidence => ["provider_error", {}, { status: "cli_error", cli_invoked: false, ...evidence }]),
    ["other", {}, { status: "cli_error", provider_failure: { provider_error_code: "400" } }],
    ["other", {}, { status: "output_limit_exceeded" }],
    ["preflight_failed", {}, { status: "unsupported_cli", cli_invoked: false }, "invalid_receipt"],
    ["invalid_review", {}, {}, "receipt:review_schema:private-review"],
    ["invalid_review", {}, {}, "receipt:review_gate_mismatch"],
    ["invalid_review", {}, {}, "invalid_receipt:stdout_not_one_json_object"],
    ["other", {}, { status: "ok" }, "binding:unobserved"],
  ];
  for (const [failure, execution, receipt, reason] of cases) {
    assert.equal(classifySide({ execution, receipt, reason }).failure, failure, JSON.stringify({ execution, receipt, reason }));
  }
  assert.deepEqual(classifySide({ receipt: { status: "ok" }, reason: "receipt:review_schema:private-review" }),
    { failure: "invalid_review", detail: "receipt:review_schema" });
  assert.equal(classifySide({ receipt: { status: "cli_error" }, reason: "execution:nonzero_exit:1" }).detail, "cli_error");
  assert.ok(Object.isFrozen(FAILURES) && FAILURES.every(Object.isFrozen));
  assert.deepEqual(FAILURES.map(([key]) => key), ["timeout", "model_drift", "invalid_review", "shard_evidence_gap",
    "output_truncated", "stream_capped", "io_error", "cancelled", "provider_error", "host_killed", "preflight_failed", "other"]);
});

test("coverage counts eligible votes even when a FAIL accompanies a timeout, and includes preflight attempts", () => {
  const base = root();
  archive(base, "pass", { material_kind: "plan" });
  archive(base, "one", { zcode: { review: { findings: [finding("confirmed_defect", "F1")] } }, mmx: timeout });
  archive(base, "neither", { zcode: { receipt: { model: "wrong" }, execution: { ended_at: "2025-01-01T00:00:03Z" } },
    mmx: { receipt: { status: "cli_error", http_status: 503 } } });
  marker(base, "blocked", "preflight.json", preflight);
  marker(base, "blocked2", "preflight.json", { ...preflight, reason: "dependency_missing" });
  const report = collect([base]);
  const { rows, total: sum, by_material_kind: kinds } = report;
  const runs = byName(rows);
  assert.deepEqual(sum, summarize(rows));
  assert.equal(sum.attempts, 5);
  assert.equal(sum.preflight_failed, 2);
  assert.deepEqual(sum.coverage, { both: 1, one: 1, none: 3, running: 0, liveness_unknown: 0 });
  assert.deepEqual(sum.gates, { PASS: 1, FAIL: 1, NOT_EVALUATED: 1 });
  assert.equal(kinds.plan.attempts, 3);
  assert.equal(kinds.plan.latency_seconds.zcode.all.n, 1);
  assert.deepEqual(kinds.plan.requests, { zcode: 1, mmx: 1 });
  assert.equal(kinds.content.latency_seconds.mmx.all.n, 2);
  assert.equal(kinds.content.latency_seconds.mmx.valid.n, 0);
  assert.equal(kinds.content.latency_seconds.zcode.valid.n, 1);
  assert.equal(runs.pass.failure, null);
  assert.equal(runs.one.coverage, "one");
  assert.equal(runs.one.sides.zcode.verdict, "FAIL");
  assert.equal(runs.one.failure, "timeout");
  assert.equal(runs.neither.failure, "provider_error");
  assert.equal(runs.neither.failure_detail, "cli_error");
  assert.equal(sum.failures.sides.zcode.model_drift, 1);
  assert.equal(sum.failures.sides.mmx.timeout, 1);
  assert.equal(runs.blocked.failure_detail, "release_changed");
  assert.equal(runs.blocked2.failure_detail, "dependency_missing");
  assert.deepEqual(runs.blocked.executions, []);
  assert.equal(total(sum.failures.attempts), 4);
});

test("ties and missing end times prefer ZCode, cancellation overrides the side failure, and unlaunched CLI has no duration", () => {
  const base = root();
  const zcode = { receipt: { status: "unsupported_cli", cli_invoked: false }, execution: { exit_code: 2 } };
  archive(base, "tie", { zcode, mmx: timeout });
  archive(base, "missing", { zcode, mmx: { ...timeout, execution: { ...timeout.execution, ended_at: null } } });
  archive(base, "cancel", { zcode, mmx: { execution: { state: "cancelled" }, receipt: null } });
  const { rows, total: sum } = collect([base]);
  const runs = byName(rows);
  assert.equal(runs.tie.failure, "preflight_failed");
  assert.equal(runs.missing.failure, "preflight_failed");
  assert.equal(runs.cancel.failure, "cancelled");
  assert.equal(sum.preflight_failed, 0);
  assert.equal(sum.latency_seconds.zcode.all.n, 0);
  assert.equal(sum.latency_seconds.mmx.all.n, 1);
  assert.equal(total(sum.failures.attempts), 3);
});

test("unfinished attempts use owner identity and injected liveness, and status errors remain local", () => {
  const base = root();
  const started = "2025-05-03T00:00:00Z", pid = process.pid + 4;
  const dead = pending(base, "d", pid, started, "old");
  write(path.join(dead, "zcode-execution.json"), { state: "completed", started_at: started, ended_at: "2025-05-03T00:00:02Z" });
  write(path.join(dead, "zcode-stdout.json"), { cli_invoked: true, native_request_budget: { attempts: 1 } });
  fs.cpSync(dead, path.join(base, "duplicate"), { recursive: true });
  pending(base, "running", pid + 1, started, "same");
  pending(base, "unknown", pid + 2, started, null);
  const processStart = id => id === pid ? null : "same";
  const report = collect([base], { processStart });
  const runs = byName(report.rows);
  assert.equal(report.skipped.duplicates, 1);
  assert.equal(runs.d.started_at, started);
  assert.equal(runs.d.status, "terminal_unconfirmed");
  assert.equal(runs.d.coverage, "none");
  assert.equal(runs.d.failure, "host_killed");
  assert.equal(report.total.latency_seconds.zcode.all.p50, 2);
  assert.equal(report.total.latency_seconds.zcode.valid.n, 0);
  assert.equal(report.total.requests.zcode, 1);
  assert.equal(runs.running.coverage, "running");
  assert.equal(runs.unknown.coverage, "liveness_unknown");
  assert.equal(runs.running.failure, null);
  assert.equal(runs.unknown.failure, null);
  assert.equal(report.total.running, 1);
  assert.equal(total(report.total.failures.attempts), 1);
  assert.match(render(report), /样本只有 1 次，数字仅供参考/);
  assert.equal(collect([dead], { processStart: () => null }).rows[0].coverage, "liveness_unknown");
  const broken = collect([dead], { processStart: () => { throw new Error("private-review"); } });
  assert.equal(broken.rows[0].status, "unreadable");
  assert.deepEqual(broken.total.failures.other, { unreadable: 1 });
});

test("a sharded parent counts once, but uses all planned votes and each child's own execution", async t => {
  for (const [shards, coverage, zcode, failure, count] of [
    [undefined, "both", "PASS", null, 4],
    [[{}, { zcode: { review: { summary: "private-review" } } }], "both", "PASS", "shard_evidence_gap", 4],
    [[{ zcode: { review: { findings: [finding("evidence_gap", "AC-1")] } } }], "both", "NOT_EVALUATED", "shard_evidence_gap", 4],
    [[{ zcode: { review: { findings: [finding("confirmed_defect", "AC-1")] } }, mmx: timeout }], "one", "FAIL", "timeout", 2],
    [[{ mmx: timeout }], "none", null, "timeout", 2],
    [[{}, { incomplete: true, preflight }], "none", null, "preflight_failed", 2],
    [[{ incomplete: true }], "none", null, "host_killed", 0],
  ]) {
    const base = root(), dir = path.join(base, "sharded");
    const saved = await currentShardedArchive(t, dir, { native_entries, shards });
    const before = snapshot(dir);
    const { rows, total: sum } = collect([base, path.join(dir, "parts")]);
    assert.deepEqual(snapshot(dir), before);
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.equal(row.dir, dir);
    assert.equal(row.sharded, true);
    assert.equal(row.status, "archived");
    assert.equal(row.coverage, coverage);
    assert.equal(row.sides.zcode.verdict, zcode);
    assert.equal(row.failure, failure);
    assert.equal(row.executions.length, count);
    assert.equal(row.review_gate, saved.review_gate);
    assert.equal(sum.latency_seconds.zcode.valid.n, count / 2);
    assert.equal(sum.requests.zcode, count / 2);
    if (count) assert.equal(row.started_at, "2025-01-01T00:00:00Z");
    if (failure === "preflight_failed") assert.equal(row.failure_detail, "release_changed");
    if (failure === "shard_evidence_gap") {
      assert.equal(saved.delivery_complete, true);
      assert.equal(sum.failures.attempts.shard_evidence_gap, 1);
      assert.equal(row.review_gate, "NOT_EVALUATED");
    }
  }
});

test("each incomplete conclusion contributes to exactly one closed failure category", async t => {
  const base = root();
  for (const [name, patch] of [
    ["timeout", timeout],
    ["model_drift", { receipt: { model: "wrong" } }],
    ["invalid_review", { receipt: { text: "private-review" } }],
    ["output_truncated", { receipt: { truncated: true } }],
    ["stream_capped", { receipt: { status: "output_limit" } }],
    ["io_error", { receipt: { status: "capture_error" } }],
    ["cancelled", { execution: { state: "cancelled" } }],
    ["provider_error", { receipt: { status: "quota_error" } }],
    ["host_killed", { execution: { signal: "SIGKILL" } }],
    ["other", { receipt: { status: "cli_error" } }],
  ]) archive(base, name, { mmx: patch });
  marker(base, "preflight_failed", "preflight.json", preflight);
  await currentShardedArchive(t, path.join(base, "shard_evidence_gap"),
    { native_entries, shards: [{ mmx: { review: { summary: "private-review" } } }] });
  archive(base, "pass");
  const { rows, total: sum } = collect([base]);
  const byKey = byName(rows);
  for (const [key] of FAILURES) {
    assert.equal(byKey[key].failure, key);
    assert.equal(sum.failures.attempts[key], 1);
  }
  assert.equal(total(sum.failures.attempts), sum.attempts - 1);
  assert.deepEqual(sum.failures.other, { cli_error: 1 });
});

test("deduplication prefers intact archives, then shorter paths and lexical order, including shard copies", async t => {
  const base = root();
  const good = archive(base, "good");
  for (const name of ["a", "safe", "longer"]) fs.cpSync(good, path.join(base, name), { recursive: true });
  fs.appendFileSync(path.join(base, "a", "result.json"), " ");
  const shard = path.join(base, "shard");
  await currentShardedArchive(t, shard, { native_entries });
  fs.cpSync(shard, path.join(base, "shard-backup"), { recursive: true });
  const report = collect([base]);
  assert.deepEqual(report.rows.map(row => row.dir), [good, shard]);
  assert.equal(report.skipped.duplicates, 4);
  assert.equal(report.total.coverage.both, 2);
});

test("only integrity-preserving version drift keeps stored decisions", () => {
  const base = root();
  const old = archive(base, "old");
  pinArchive(old, "0.5.1", "0".repeat(64));
  const changed = archive(base, "changed");
  fs.appendFileSync(path.join(changed, "result.json"), " ");
  const mismatch = archive(base, "mismatch");
  reseal(mismatch, "result.json", { ...json(path.join(mismatch, "result.json")), review_gate: "FAIL" });
  const { rows, total: sum, by_material_kind: kinds } = collect([base]);
  const runs = byName(rows);
  assert.equal(runs.old.coverage, "both");
  assert.equal(runs.old.review_gate, "PASS");
  assert.equal(runs.old.material_kind, "unlabeled");
  assert.equal(kinds.unlabeled.attempts, 1);
  assert.equal(runs.changed.status, "invalid_archive");
  assert.equal(runs.mismatch.failure_detail, "replay=mismatch");
  for (const name of ["changed", "mismatch"]) {
    assert.equal(runs[name].failure, "other");
    assert.equal(runs[name].review_gate, null);
    assert.equal(runs[name].coverage, "none");
    assert.deepEqual(runs[name].executions, []);
  }
  assert.deepEqual(sum.failures.other, { invalid_archive: 1, "replay=mismatch": 1 });
  assert.deepEqual(sum.gates, { PASS: 1, FAIL: 0, NOT_EVALUATED: 0 });
});

test("only a readable request can identify a real CLI, while a standalone preflight still counts", () => {
  const base = root();
  marker(base, "orphan", "record-manifest.json", { backend: "real", native_entries });
  const broken = marker(base, "broken", "record-manifest.json", { backend: "real" });
  fs.writeFileSync(path.join(broken, "request.json"), "{");
  const oversized = marker(base, "oversized", "record-manifest.json", { backend: "real", sharded: true });
  const request = { backend: "real", packet_sha256: "packet", native_entries };
  fs.writeFileSync(path.join(oversized, "sharded-request.json"), JSON.stringify(request).padEnd(1024 * 1024 + 1));
  marker(base, "no-fingerprint", "request.json", { ...request, native_entries: {} });
  marker(base, "wrong-cli", "sharded-request.json", { ...request, native_entries: { zcode: "wrong" } });
  const only = marker(base, "preflight", "preflight.json", preflight);
  const report = collect([base]);
  assert.deepEqual(report.rows.map(row => row.dir), [only]);
  assert.equal(report.skipped.unrecognized_cli, 5);
  assert.equal(report.total.preflight_failed, 1);
  assert.equal(report.total.failures.attempts.other, 0);
});

test("scan finds independent nested attempts and skips only direct run internals and excluded directories", () => {
  const base = root(), parent = archive(base, "new");
  const moved = archive(parent, "moved");
  const older = archive(moved, "older");
  const blocked = marker(parent, "blocked", "preflight.json", preflight);
  for (const name of ["parts", "coverage", "zcode-artifacts", "tmp"]) {
    marker(blocked, name + "/hidden", "preflight.json", preflight);
  }
  const ordinary = marker(parent, "backups/tmp/kept", "preflight.json", preflight);
  const excluded = archive(parent, "excluded");
  const report = collect([base], { exclude: [excluded] });
  assert.deepEqual(report.rows.map(row => row.dir).sort(), [parent, moved, older, blocked, ordinary].sort());
  assert.equal(report.total.coverage.both, 3);
  assert.equal(report.total.preflight_failed, 2);
});

test("scan bypasses foreign marker files and still finds old runs under skipped backends", t => {
  const base = root(), elsewhere = root();
  const foreign = marker(base, "foreign", "request.json", { backend: "real" });
  write(path.join(foreign, "preflight.json"), { status: "preflight_failed" });
  write(path.join(foreign, "owner.json"), { pid: process.pid });
  const kept = archive(foreign, "kept");
  const fixture = marker(base, "fixture", "request.json", { backend: "fixture", packet_sha256: "fake" });
  const inFixture = archive(fixture, "moved");
  const synthetic = path.join(base, "synthetic");
  currentArchive(synthetic, packet("synthetic"));
  const inSynthetic = archive(synthetic, "older");
  for (const name of [".git", "node_modules", "unreadable"]) marker(base, name + "/child", "preflight.json", preflight);
  marker(elsewhere, "excluded", "preflight.json", preflight);
  fs.symlinkSync(elsewhere, path.join(base, "link"), "dir");
  fs.symlinkSync(path.join(elsewhere, "excluded", "preflight.json"), path.join(base, "preflight.json"), "file");
  const readdir = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (dir, ...args) => {
    if (dir === path.join(base, "unreadable")) throw new Error("denied");
    return readdir(dir, ...args);
  });
  const report = collect([base]);
  assert.deepEqual(report.rows.map(row => row.dir).sort(), [kept, inFixture, inSynthetic].sort());
  assert.deepEqual(report.skipped, { duplicates: 0, fixture: 1, unrecognized_cli: 1, unreadable_dirs: 1 });
});

test("the 1 MiB limit and symlink refusal apply before status, including child records, and JSON keys must be unique", async t => {
  const base = root(), max = 1024 * 1024;
  const markerText = JSON.stringify(preflight);
  const forbidden = new Set();
  for (const [name, length] of [["limit", max], ["large", max + 1]]) {
    const dir = marker(base, name, "preflight.json", preflight);
    const file = path.join(dir, "preflight.json");
    fs.writeFileSync(file, markerText.padEnd(length));
    if (length > max) forbidden.add(file);
  }
  fs.writeFileSync(path.join(base, "preflight.json"), '{"status":"ignored","status":"preflight_failed","round_status":"NOT_EVALUATED"}');
  const pendingDir = pending(base, "unfinished", process.pid, "2025-01-01T01:00:00Z", null);
  const link = path.join(pendingDir, "mmx-stdout.json");
  fs.symlinkSync(path.join(base, "limit", "preflight.json"), link, "file");
  forbidden.add(link);
  const shard = path.join(base, "sharded");
  await currentShardedArchive(t, shard, { native_entries });
  const large = path.join(shard, "parts/S-0002/run/result.json");
  fs.appendFileSync(large, " ".repeat(max));
  forbidden.add(large);
  const read = fs.readFileSync, attempted = [];
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (forbidden.has(file)) attempted.push(file);
    return read(file, ...args);
  });
  const { rows } = collect([base], { processStart: () => null });
  assert.deepEqual(attempted, []);
  const runs = byName(rows);
  assert.equal(rows.length, 3);
  assert.equal(runs.limit.status, "preflight_failed");
  assert.equal(runs.unfinished.status, "unreadable");
  assert.equal(runs.sharded.status, "unreadable");
});

test("local date endpoints include the earliest start and marker mtime, with repeated roots and exclusions", () => {
  const first = root(), second = root();
  const date = (day, hour) => new Date(2025, 4, day, hour, 0, 0);
  const late = date(4, 0).toISOString(), early = date(2, 0).toISOString();
  archive(first, "first", { zcode: { execution: { started_at: late, ended_at: late } },
    mmx: { execution: { started_at: early, ended_at: late } } });
  for (const [name, day] of [["before", 1], ["last", 3], ["after", 4], ["skip", 3], ["skip-two", 3]]) {
    const dir = marker(second, name, "preflight.json", preflight);
    fs.utimesSync(path.join(dir, "preflight.json"), date(day, 23), date(day, 23));
  }
  const output = cli(0, "--root", first, "--root", second, "--root", first, "--since", "2025-05-02", "--until", "2025-05-03",
    "--exclude", path.join(second, "skip"), "--exclude", path.join(second, "skip-two"), "--json");
  const { rows } = JSON.parse(output);
  assert.deepEqual(rows.map(row => row.started_at), [early, date(3, 23).toISOString()]);
  assert.deepEqual(rows.map(row => path.basename(row.dir)), ["first", "last"]);
});

test("usage errors identify the offending argument before printing usage and exit 2", () => {
  const base = root(), link = path.join(base, "link"), missing = path.join(base, "missing");
  const target = root();
  fs.mkdirSync(path.join(target, "child"));
  fs.symlinkSync(target, link, "dir");
  const args = ["--root", base];
  for (const [bad, ...expected] of [
    [[], "缺少", "--root"],
    [["--root"], "--root", "缺少值"],
    [["--unknown"], "未知参数", "--unknown"],
    [["--root", missing], "不存在", missing],
    [["--root", link], "符号链接", link],
    [["--root", path.join(link, "child")], "符号链接", path.join(link, "child")],
    [["--root", script], "不是目录", script],
    [[...args, "--exclude", "--json"], "--exclude", "缺少值"],
    [[...args, "--json", "--json"], "重复参数", "--json"],
    [[...args, "--since", "2025-02-29"], "--since", "YYYY-MM-DD", "2025-02-29"],
    [[...args, "--until", "2025-2-1"], "--until", "YYYY-MM-DD", "2025-2-1"],
    [[...args, "--since", "2025-02-02", "--until", "2025-02-01"], "--since", "不能晚于", "--until"],
  ]) {
    const [reason, usage] = cli(2, ...bad).split("\n");
    for (const phrase of expected) assert.ok(reason.includes(phrase), reason);
    assert.match(usage, /^用法\s+review-ledger\.js --root DIR/);
  }
});

test("both report formats leave archives byte-identical and never expose review material or parser diagnostics", () => {
  const base = root();
  archive(base, "run", { zcode: { review: { summary: "private-review" } },
    mmx: { receipt: { text: JSON.stringify({ version: "private-review", findings: [], summary: "private-review" }) } } });
  archive(base, "other", { mmx: { receipt: { status: "cli_error" } } });
  const before = snapshot(base);
  const text = cli(0, "--root", base);
  assert.match(text, /尝试与判决覆盖/);
  assert.match(text, /两侧都失败时取先结束的一侧/);
  assert.match(text, /结构错误/);
  assert.doesNotMatch(text, /模型漂移/);
  assert.match(text, /其他明细.*cli_error/);
  assert.match(text, /样本只有 2 次，数字仅供参考/);
  const stdout = cli(0, "--root", base, "--json");
  assert.match(stdout, /^[^\r\n]+\n$/);
  const report = JSON.parse(stdout);
  assert.equal(report.rows.length, 2);
  assert.equal(byName(report.rows).run.failure_detail, "receipt:review_schema");
  assert.equal(text, render(report) + "\n");
  assert.deepEqual(snapshot(base), before);
  for (let i = 0; i < 18; i++) marker(base, "blocked-" + i, "preflight.json", preflight);
  assert.doesNotMatch(render(collect([base])), /样本只有/);
});

test("Markdown rounds seconds and shows the longest valid vote even when a timeout takes longer", () => {
  const base = root();
  archive(base, "valid", { zcode: { execution: { ended_at: "2025-01-01T00:00:02.600Z" } }, mmx: timeout });
  archive(base, "slow", { zcode: { ...timeout, execution: { ...timeout.execution, ended_at: "2025-01-01T00:00:09.400Z" } },
    mmx: timeout });
  const lines = cli(0, "--root", base).split("\n");
  assert.ok(lines.includes("| 合计 | 2 | 0 | 0 | 1 | 1 | 0 | 0 |"));
  assert.ok(lines.includes("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"));
  assert.ok(lines.includes("| content | ZCode | 2 | 3 | 9 | 1 | 3 | 3 | 3 |"));
  assert.ok(lines.includes("| 合计 | MMX | 2 | 1 | 1 | 0 | — | — | — |"));
  const { zcode } = JSON.parse(cli(0, "--root", base, "--json")).total.latency_seconds;
  assert.equal(zcode.all.max, 9.4);
  assert.equal(zcode.valid.max, 2.6);
});

test("nearest ranks at n=1, 2 and 10 use execution timestamps, with only integer request counts", () => {
  const base = root();
  for (let seconds = 1; seconds <= 10; seconds++) {
    const ended_at = new Date(Date.UTC(2025, 0, 1, 0, 0, seconds)).toISOString();
    archive(base, String(seconds), { zcode: { execution: { ended_at }, receipt: { elapsed_ms: 90000 } },
      mmx: { receipt: { native_request_budget: { attempts: seconds === 1 ? 3 : seconds === 2 ? "2" : 0.5 } } } });
  }
  const { rows, total: sum } = collect([base]);
  assert.deepEqual(sum.requests, { zcode: 10, mmx: 3 });
  for (const [n, p50, p90] of [[1, 1, 1], [2, 1, 2], [10, 5, 9]]) {
    const { zcode, mmx } = summarize(rows.slice(0, n).reverse()).latency_seconds;
    assert.deepEqual(zcode.all, { n, p50, p90, max: n });
    assert.deepEqual(zcode.valid, zcode.all);
    assert.deepEqual(mmx.valid, { n: 0, p50: null, p90: null, max: null });
  }
});

test("raw stream sizes come from gzip receipts and actual files, with equal byte counts for legacy streams", () => {
  const base = root(), data = Buffer.from("private-material\n".repeat(60000)), gz = gzipSync(data);
  const packed = archive(base, "packed"), plain = archive(base, "plain");
  const name = "zcode-artifacts/stdout.ndjson";
  for (const [dir, file, bytes] of [[plain, name, data], [packed, name + ".gz", gz]]) {
    fs.writeFileSync(path.join(dir, file), bytes);
    const manifest = path.join(dir, "record-manifest.json"), contents = json(manifest);
    contents.files[file] = digest(path.join(dir, file));
    write(manifest, contents);
  }
  reseal(packed, "zcode-artifacts/receipt.json", { raw_stdout: { file: "stdout.ndjson.gz", bytes: data.length, compressed_bytes: gz.length,
    sha256: createHash("sha256").update(data).digest("hex"), complete: true } });
  const { total: sum, rows } = JSON.parse(cli(0, "--root", base, "--json"));
  const lines = cli(0, "--root", base).split("\n");
  assert.ok(lines.includes("| 压缩前 | 2 | 1.02 | 1.02 | 1.02 |"));
  assert.ok(lines.includes("| 落盘 | 2 | 0.00 | 1.02 | 1.02 |"));
  assert.equal(sum.coverage.both, 2);
  assert.deepEqual(sum.raw_stream, { n: 2,
    raw_bytes: { n: 2, p50: data.length, p90: data.length, max: data.length },
    stored_bytes: { n: 2, p50: gz.length, p90: data.length, max: data.length } });
  assert.equal(byName(rows).packed.executions[0].stored_bytes, gz.length);
  assert.equal(byName(rows).plain.executions[0].stored_bytes, data.length);
});
