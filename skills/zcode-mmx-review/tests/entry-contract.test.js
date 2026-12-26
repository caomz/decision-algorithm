"use strict";
const { cleanEnv } = require("./support/env.js");
const { after, test } = require("node:test");
const { teardown } = require("./support/teardown.js");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const runner = require.resolve("../scripts/review-run.js");
const { SKILLS, evaluateSide, readRunStatus, MATERIAL_KINDS } = require(runner);
const { parentMarginSeconds } = require("../scripts/real-round.js");
after(() => teardown());

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "zmx-entry-"));
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const invoke = (args, entry = runner, extra = {}) => spawnSync(process.execPath, [entry, ...args], {
  env: cleanEnv(extra), encoding: "utf8", timeout: 30000,
});

function copySkills(omit) {
  const root = temp();
  for (const skill of ["zcode", "mmx", "zcode-mmx-review"]) {
    fs.cpSync(path.join(SKILLS, skill), path.join(root, skill), {
      recursive: true, filter: file => !omit || file !== path.join(SKILLS, omit),
    });
  }
  return { root, entry: path.join(root, "zcode-mmx-review/scripts/review-run.js") };
}

test("omitted, default and video profiles share the same argv regardless of standalone MMX timeouts", () => {
  const { root, entry } = copySkills();
  const profile = path.join(root, "mmx/profiles/local.json");
  fs.writeFileSync(profile, JSON.stringify({ ...read(profile), request_timeout_seconds: 13, wrapper_timeout_seconds: 17 }));
  const { argsFrom, assembleInputs, LIMITS } = require(entry);
  assert.equal(LIMITS.defaultTimeout, 900);
  assert.equal(LIMITS.timeoutMax, 3570);
  for (const extra of [[], ["--profile", "default"], ["--profile", "video"]]) {
    const args = argsFrom(["run", "--backend", "real", "--packet", path.join(root, "input"), "--out", path.join(root, "run"),
      "--material-kind", "video", ...extra]);
    assert.equal(args.timeoutReason, undefined);
    const { zcode, mmx } = assembleInputs({ timeoutSeconds: args.timeout, maxTokens: args.maxTokens });
    for (const [argv, key, seconds] of [[zcode.argv, "--timeout-seconds", "900"], [mmx.argv, "--timeout", "900"],
      [mmx.argv, "--wrap-timeout", "930"]]) assert.equal(argv[argv.indexOf(key) + 1], seconds);
  }
  assert.equal(parentMarginSeconds("1", 80), 180);
  assert.equal(parentMarginSeconds("0", 80), 95);
  assert.equal(parentMarginSeconds(undefined, 10), 60);
});

for (const mode of ["--offline", "--runtime"]) {
  test("parent_deadline warning does not change doctor verdict " + mode, () => {
    const result = invoke(["doctor", mode, "--json"], runner, { PATH: "" });
    const report = JSON.parse(result.stdout);
    assert.equal(result.status, mode === "--offline" ? 0 : 1);
    assert.equal(report.status, mode === "--offline" ? "ok" : "failed");
    assert.equal(report.reason, report.checks.find(c => !c.ok)?.reason);
    assert.equal(report.warnings.length, 1);
    const [warning] = report.warnings;
    assert.equal(warning.name, "parent_deadline");
    assert.equal(warning.kill_grace_seconds, 12);
    assert.deepEqual(warning.profiles, {
      default: { request_seconds: 900, mmx_wrapper_seconds: 930, parent_seconds: 995 },
      video: { request_seconds: 900, mmx_wrapper_seconds: 930, parent_seconds: 995 },
    });
    assert.match(warning.note, /parent_seconds.*kill grace.*background.*status --run/);
    const text = invoke(["doctor", mode], runner, { PATH: "" });
    assert.equal(text.status, result.status);
    assert.deepEqual(text.stdout.split("\n").filter(line => line.startsWith("WARN ")),
      ["WARN parent_deadline " + JSON.stringify(warning)]);
    const slot = invoke(["doctor", mode, "--json"], runner, { PATH: "", MMX_GLOBAL_SLOT: "1" });
    assert.equal(slot.status, result.status);
    const profiles = JSON.parse(slot.stdout).warnings[0].profiles;
    assert.equal(profiles.default.parent_seconds, 1080);
    assert.equal(profiles.video.parent_seconds, 1080);
  });
}

for (const [label, dependency, throws] of [
  ["static", "mmx/scripts/mmx-native-budget.js"],
  ["lazy", "zcode-mmx-review/scripts/real-round.js"],
  ["throws at load", "zcode-mmx-review/scripts/real-round.js", true],
]) {
  test("dependency_missing accounts only for unambiguous new real outputs: " + label, () => {
    const { root, entry } = copySkills(throws ? undefined : dependency);
    if (throws) fs.appendFileSync(path.join(root, dependency), '\nthrow Error("private: " + __filename);\n');
    const attempt = args => {
      const child = invoke(args, entry);
      assert.equal(child.status, 2);
      assert.equal(child.stderr, "error: dependency_missing: " + dependency + "\n");
      return child.stdout;
    };
    const prefix = ["run", "--backend", "real", "--out"];
    const out = path.join(root, "new");
    const stdout = attempt([...prefix, out, "--material-kind", "change"]);
    const record = read(path.join(out, "preflight.json"));
    assert.equal(stdout, JSON.stringify(record) + "\n");
    assert.deepEqual(record, { status: "preflight_failed", round_status: "NOT_EVALUATED", review_gate: "NOT_EVALUATED",
      native_requests: 0, side: null, reason: "dependency_missing", dependency, material_kind: "change", exit_code: 2 });
    assert.deepEqual(fs.readdirSync(out), ["preflight.json"]);
    const blank = path.join(root, "blank");
    assert.equal(JSON.parse(attempt([...prefix, blank, "--material-kind", "bogus"])).material_kind, null);
    const occupied = path.join(root, "occupied"), sentinel = path.join(occupied, "keep");
    fs.mkdirSync(occupied);
    fs.writeFileSync(sentinel, "unchanged");
    const unused = path.join(root, "unused");
    for (const args of [[...prefix, occupied], [...prefix, path.join(unused, "missing-parent")],
      [...prefix, unused, "--backend", "real"], [...prefix, unused, "--out", blank],
      [...prefix, ""], [...prefix, "--packet"], ["run", "--backend", "fixture", "--out", unused],
      ["doctor", "--runtime", "--json"]]) {
      assert.equal(attempt(args), "");
      assert.equal(fs.existsSync(unused), false);
      assert.deepEqual(fs.readdirSync(occupied), ["keep"]);
      assert.equal(fs.readFileSync(sentinel, "utf8"), "unchanged");
    }
    if (label === "static") assert.throws(() => require(entry), { code: "MODULE_NOT_FOUND" });
  });
}

test("usage errors leave no output for invalid parents, inputs and retry archives", () => {
  const dir = temp(), packet = path.join(dir, "packet"), out = path.join(dir, "run");
  fs.writeFileSync(packet, JSON.stringify({ facts: [{ id: "F1", text: "input" }] }));
  const base = ["run", "--backend", "real", "--material-kind", "content"];
  const missing = path.join(dir, "missing");
  const bad = path.join(dir, "bad");
  fs.writeFileSync(bad, "[");
  for (const [input, target, ...extra] of [[packet, path.join(missing, "new")], [packet, path.join(packet, "new")],
    [missing, out], [bad, out], [packet, out, "--retry-from", missing, "--retry-reason", "test"],
    [packet, out, "--unknown"], [packet, out, "--require-evidence", "goal"]]) {
    const result = invoke([...base, "--packet", input, "--out", target, ...extra]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /^usage error:/);
    assert.equal(result.stdout, "");
    assert.equal(fs.existsSync(out), false);
    assert.equal(fs.existsSync(missing), false);
  }
});

test("out rejects a dangling link but accepts a directory through a parent link", {
  skip: process.platform === "win32" && "creating symbolic links may require elevated privileges on Windows",
}, () => {
  const root = temp(), link = path.join(root, "link"), dangling = path.join(root, "broken");
  const packet = path.join(root, "packet");
  fs.writeFileSync(packet, JSON.stringify({ facts: [{ id: "F1", text: "input" }] }));
  fs.symlinkSync(path.join(root, "absent"), dangling);
  fs.symlinkSync(root, link);
  const base = ["run", "--backend", "real", "--material-kind", "other", "--packet", packet, "--out"];
  const rejected = invoke([...base, dangling]);
  assert.match(rejected.stderr, /^usage error: --out/);
  assert.equal(rejected.status, 2);
  assert.ok(fs.lstatSync(dangling).isSymbolicLink());
  const blocked = invoke([...base, path.join(link, "fresh")], runner, { PATH: "" });
  assert.equal(blocked.status, 2);
  assert.equal(JSON.parse(blocked.stdout).status, "preflight_failed");
  const status = invoke(["status", "--run", path.join(root, "fresh")]);
  assert.equal(status.status, 0);
  assert.equal(JSON.parse(status.stdout).material_kind, "other");
});

test("status distinguishes unavailable self, missing owner start, PID reuse and recursive parts", () => {
  const root = temp(), pid = process.pid + 1;
  const owner = path.join(root, "owner.json");
  const status = probe => readRunStatus(root, { processStart: probe });
  const live = id => id === process.pid ? "self" : "owner";
  assert.equal(status(live).status, "terminal_unconfirmed");
  fs.writeFileSync(owner, "{");
  assert.equal(status(live).status, "terminal_unconfirmed");
  fs.writeFileSync(owner, JSON.stringify({ pid, started_at: "then", process_start: "owner" }));
  const unknown = status(id => { assert.equal(id, process.pid); return null; });
  assert.equal(unknown.status, "liveness_unknown");
  assert.equal(unknown.liveness_reason, "self_start_unavailable");
  assert.equal(unknown.started_at, "then");
  assert.equal(unknown.sides.mmx.state, "unobserved");
  assert.equal(unknown.retry_allowed, false);
  assert.equal(status(live).status, "running");
  assert.equal(status(() => "reused").status, "terminal_unconfirmed");
  for (const process_start of [null, undefined]) {
    fs.writeFileSync(owner, JSON.stringify({ pid, process_start }));
    assert.equal(status(live).status, "liveness_unknown");
    assert.equal(status(live).liveness_reason, "owner_start_unrecorded");
    assert.equal(status(id => id === pid ? null : "self").status, "terminal_unconfirmed");
  }
  const part = path.join(root, "parts/S-0001/run");
  fs.mkdirSync(part, { recursive: true });
  fs.writeFileSync(path.join(part, "owner.json"), JSON.stringify({ pid, process_start: "owner" }));
  assert.equal(status(live).parts[0].status, "running");
  assert.equal(status(() => null).parts[0].liveness_reason, "self_start_unavailable");
});

test("status returns unreadable for malformed preflight and refuses a missing directory", () => {
  const dir = temp(), file = path.join(dir, "preflight.json");
  assert.equal(invoke(["status", "--run", path.join(dir, "absent")]).status, 2);
  for (const text of ["{", "null", "[]", '"broken"', '{"reason":1,"reason":2}']) {
    fs.writeFileSync(file, text);
    const result = invoke(["status", "--run", dir]);
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), { status: "unreadable", record: "preflight.json", retry_allowed: false });
  }
  fs.writeFileSync(file, '{"reason":"blocked","material_kind":null}');
  const record = readRunStatus(dir, { processStart: () => assert.fail("must not probe") });
  assert.equal(record.status, "preflight_failed");
  assert.equal(record.reason, "blocked");
  assert.equal(record.material_kind, null);
});

const execution = { state: "completed", exit_code: 0, signal: null,
  started_at: "2026-01-01T00:00:00Z", ended_at: "2026-01-01T00:00:07.500Z" };
const receipt = { cli_invoked: true, exit_code: 0, status: "ok", complete: true, truncated: false, signal: null,
  elapsed_ms: 2999, model: "MiniMax-M4", model_identity_source: "response.model", stop_reason: "end_turn",
  text: JSON.stringify({ version: 1, summary: "Checked: F1; Not checkable: none.", findings: [] }) };
function vote(exec, changes, side = "mmx") {
  return evaluateSide(side, {
    execution: { ...execution, ...exec },
    stdoutBytes: Buffer.from(typeof changes === "string" ? changes : JSON.stringify({ ...receipt, ...changes })),
    expected: { backend: "fixture", ids: ["F1"], argv: [], promptBytes: Buffer.from("input") },
    observed: { argv: [], prompt_file_b64: Buffer.from("input").toString("base64") },
  });
}

for (const [basis, layer, exec, changes, seconds, side = "mmx"] of [
  ["spawn_error", "wrapper", { state: "spawn_error" }, "", 7],
  ["not_started", null, { state: "not_started" }, "", null],
  ["cancelled", null, { state: "cancelled" }, "", 7],
  ["parent_deadline", "wrapper", { state: "timed_out" }, { status: "quota_error" }, 7],
  ["invalid_receipt", "wrapper", {}, "[]", 7],
  ["wrapper_deadline", "wrapper", {}, { status: "quota_error", transport_diagnostic: { stage: "wrapper" } }, 2],
  ["provider_failure", "provider", {}, { status: "api_error", provider_failure: { http_status: 429 }, stream_error_detail: "event" }, 2],
  ["transport", "proxy", {}, { cli_invoked: false, transport_diagnostic: { stage: "connect" } }, 2],
  ["cli_not_invoked", "wrapper", { exit_code: 1 }, { cli_invoked: false }, 2],
  ["cli_exit", "cli", {}, { signal: "SIGTERM" }, 2, "zcode"],
  ["request_timeout", "cli", { exit_code: 1 }, { status: "timeout", exit_code: null, signal: "SIGTERM", complete: false }, 2, "zcode"],
  ["output_truncated", "provider", {}, { truncated: true, elapsed_ms: -1 }, 7],
]) {
  test("evaluateSide failure basis " + basis, () => {
    assert.deepEqual(vote(exec, changes, side).failure, { side, layer, at_seconds: seconds, basis });
  });
}

test("evaluateSide distinguishes receipt evidence from adjudication alone", () => {
  assert.equal(vote().eligible, true);
  assert.equal(vote().failure, null);
  const rejected = vote({}, { text: "bad review" });
  assert.equal(rejected.eligible, false);
  assert.equal(rejected.failure, null);
  for (const changes of [{ provider_failure: { provider_error_code: 0 } }, { http_status: 400 }, { status: "quota_error" }]) {
    assert.equal(vote({}, { status: "api_error", ...changes }).failure.basis, "provider_failure");
  }
  for (const stage of ["connect", "await_response_headers", "read_response_body"]) {
    assert.equal(vote({}, { status: "timeout", transport_diagnostic: { stage } }).failure.basis, "transport");
  }
  assert.equal(vote({}, { stream_error_detail: "event", status: "timeout" }).failure.basis, "transport");
  assert.deepEqual(vote({ exit_code: 4 }, { status: "timeout", exit_code: 4 }).failure,
    { side: "mmx", layer: "cli", at_seconds: 2, basis: "request_timeout" });
  for (const exec of [{ signal: "SIGTERM" }, { exit_code: 1 }]) assert.equal(vote(exec).failure.basis, "cli_exit");
  for (const changes of [{ exit_code: 1 }, { status: "error" }]) assert.equal(vote({}, changes).failure.basis, "cli_exit");
  assert.equal(vote({}, { complete: false }).failure.basis, "output_truncated");
  assert.equal(vote({}, "{}{}").failure.basis, "invalid_receipt");
});

test("material kinds are a frozen, closed vocabulary", () => {
  assert.ok(Object.isFrozen(MATERIAL_KINDS));
  assert.deepEqual(MATERIAL_KINDS, ["video", "change", "plan", "content", "other"]);
});
