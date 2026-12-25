"use strict";
const { cleanEnv } = require("./support/env.js");

const { test } = require("node:test");
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const runner = require("../scripts/review-run.js");
const pass = require("./fixtures/backends/scenarios.json")["both-pass"];

const gate = require.resolve("./release/real-samples-gate.js");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-gate-"));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = file => hash(fs.readFileSync(file));
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file, record) => {
  const bytes = JSON.stringify(record, null, 2) + "\n";
  fs.writeFileSync(file, bytes);
  return hash(bytes);
};
const model = { zcode: "GLM-5.4", mmx: "MiniMax-M4" };
const nativeEntries = { zcode: hash("synthetic zcode"), mmx: hash("synthetic mmx") };
const version = "0.5.0";
const compat = runner.ENTRY_COMPAT[version];

// Build a current, replayable format-2 archive entirely from fixture bytes.
// No native process, login, network, provider or real sample is involved.
function currentArchive(out, packetBytes) {
  fs.mkdirSync(out);
  const inputs = runner.buildRunPacket(packetBytes);
  runner.writeRunInputs(out, { packetBytes, inputs });
  const promptBytes = Buffer.from(inputs.prompt);
  const request = {
    backend: "real", material_kind: "content", entry_version: runner.ENTRY_VERSION, model_policy: model, native_entries: nativeEntries,
    timeout_seconds: 20, max_tokens: 1024, packet_sha256: hash(packetBytes), material_sha256: hash(inputs.materialBytes),
    evidence_ids_sha256: hash(inputs.idsBytes), prompt_sha256: hash(promptBytes),
    argv: { zcode: ["--max-output-tokens", "1024"], mmx: ["--max-tokens", "1024"] },
    provenance_code: { "real-round.js": digest(require.resolve("../scripts/real-round.js")) },
    adjudication_code: Object.fromEntries(Object.entries(runner.ADJUDICATION_FILES).map(([k, file]) => [k, digest(file)])),
  };
  write(path.join(out, "request.json"), request);
  write(path.join(out, "zcode-model-selection.json"), { model_id: model.zcode, source: "fixture" });
  const executions = {}, evaluated = {};
  const line = inputs.prompt.match(/Shard coverage S-\d+: AC-1/)?.[0];
  const review = { version: 1, summary: "Checked: fixture; Not checkable: none." + (line ? "\n" + line : ""), findings: [] };
  for (const side of ["zcode", "mmx"]) {
    const zcode = side === "zcode";
    const file = suffix => path.join(out, side + "-" + suffix);
    const argv = request.argv[side];
    const observed = {
      argv, delivery: { method: zcode ? "attachment" : "messages-file", prompt_sha256: hash(promptBytes) },
      prompt_file_b64: (zcode ? inputs.materialBytes : promptBytes).toString("base64"),
      ...(zcode ? { evidence_ids_file_b64: inputs.idsBytes.toString("base64") } : {}),
    };
    const receipt = { ...pass[side].receipt, model: model[side], text: JSON.stringify(review),
      ...(zcode ? { review, review_gate: "PASS" } : {}),
      native_request_budget: { verified: true, blocked: false, attempts: 1, limit: 1, model_request_events: 1,
        output_limit_verified: true, max_output_tokens: 1024, entry_sha256: nativeEntries[side] } };
    const stdoutBytes = Buffer.from(JSON.stringify(receipt)), stderrBytes = Buffer.alloc(0);
    fs.writeFileSync(file("stdout.json"), stdoutBytes);
    fs.writeFileSync(file("stderr.log"), stderrBytes);
    const execution = { backend: "real", wrapper: side + "/scripts/" + side + "-chat.js", state: "completed",
      exit_code: 0, signal: null, started_at: "2025-01-01T00:00:00Z", ended_at: "2025-01-01T00:00:01Z",
      argv, env_keys: [], stdout_sha256: hash(stdoutBytes), stderr_sha256: hash(stderrBytes),
      observed_input: write(file("observed-input.json"), observed) };
    write(file("execution.json"), execution);
    executions[side] = { execution, stdoutBytes, stderrBytes };
    evaluated[side] = runner.evaluateSide(side, { execution, stdoutBytes, observed,
      expected: { ...inputs, backend: "real", promptBytes, argv, requiredModel: model[side], nativeEntry: nativeEntries[side] } });
  }
  const outcome = runner.tally({ cancelled: false, sides: evaluated });
  assert.equal(outcome.review_gate, "PASS", JSON.stringify(evaluated));
  runner.writeRunRecords(out, { backend: "real", timeoutSeconds: 20, maxTokens: 1024, request,
    round: { cancelled: false, outcome, evaluated, executions } });
  const verified = runner.verifyRun(out);
  assert.equal(verified.replay, "match", JSON.stringify(verified));
}

// As in the compatibility suite, change the entry fingerprint and re-seal
// every affected record, so code drift is distinct from a broken file digest.
function pinArchive(out, fingerprint = compat["review-run.js"]) {
  const manifest = path.join(out, "record-manifest.json");
  const records = json(manifest);
  for (const name of ["request.json", "result.json"]) {
    const file = path.join(out, name);
    const record = json(file);
    record.entry_version = version;
    if (name === "request.json") {
      record.adjudication_code["review-run.js"] = fingerprint;
      delete record.material_kind;
    } else {
      for (const side of Object.values(record.providers)) delete side.failure;
    }
    records.files[name] = write(file, record);
  }
  return write(manifest, records);
}

function sample(id, dir, sharded = false) {
  return { id, path: dir, entry_version: version, sharded,
    record_manifest_sha256: digest(path.join(dir, "record-manifest.json")) };
}
const current = path.join(root, "current");
currentArchive(current, Buffer.from(JSON.stringify({ facts: [{ id: "F1", text: "offline release fixture" }] })));
function variant(id, fingerprint) {
  const dir = path.join(root, id);
  fs.cpSync(current, dir, { recursive: true });
  pinArchive(dir, fingerprint);
  return sample(id, dir);
}
const compatible = variant("compatible");

function invoke(file, status) {
  const env = cleanEnv(file === undefined ? {} : { ZMX_RELEASE_SAMPLES: file });
  const child = cp.spawnSync(process.execPath, [gate], { env, encoding: "utf8", timeout: 30000, shell: false });
  assert.ifError(child.error);
  assert.equal(child.status, status, child.stderr + child.stdout);
  assert.equal(child.stderr, "");
  assert.equal(child.stdout.trim().split("\n").length, 1);
  const report = JSON.parse(child.stdout);
  assert.equal(report.exit_code, status);
  assert.equal(report.verdict, ["PASS", "FAIL", "ERROR"][status]);
  return report;
}

function check(samples, status, format = 1) {
  const file = path.join(root, "samples.json");
  write(file, { format, samples });
  return invoke(file, status);
}

test("a pinned sample replays, refuses retry and stays byte-identical", () => {
  const snapshot = () => fs.readdirSync(compatible.path).sort().map(name => [name, digest(path.join(compatible.path, name))]);
  const before = snapshot();
  const [report] = check([compatible], 0).samples;
  assert.equal(report.id, compatible.id);
  assert.equal(report.checks.retry_refused, true);
  assert.ok(Object.values(report.checks).every(Boolean));
  assert.deepEqual(snapshot(), before);
});

test("a real-format sharded archive is checked together with a single archive", async t => {
  // Let the real shard writer seal the parent. Replace its only launcher
  // before loading it, and supply each child's records in process.
  const modulePath = require.resolve("../scripts/sharded-review.js");
  assert.equal(require.cache[modulePath], undefined, "the launcher must be intercepted before module load");
  const stub = t.mock.method(cp, "spawn", (file, args) => {
    assert.equal(file, process.execPath);
    assert.equal(args[args.indexOf("--material-kind") + 1], "content");
    const out = args[args.indexOf("--out") + 1];
    currentArchive(out, fs.readFileSync(args[args.indexOf("--packet") + 1]));
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", 0, null));
    return child;
  });
  const { runShardedReview } = require(modulePath);
  const out = path.join(root, "sharded");
  const packetBytes = Buffer.from(JSON.stringify({ facts: [{ id: "F1", text: "x".repeat(27000) }],
    goal: { request: "Check text", acceptance: ["Only x"], acceptance_scope: "per_shard" } }));
  const result = await runShardedReview({ out, packetBytes, maxShards: 2, timeoutSeconds: 20, maxTokens: 1024,
    nativeEntries, materialKind: "content" });
  assert.equal(stub.mock.callCount(), 2);
  stub.mock.restore();
  assert.equal(result.review_gate, "PASS");
  const manifest = path.join(out, "record-manifest.json");
  const records = json(manifest);
  for (const { id, providers } of result.shards) {
    for (const side of Object.values(providers)) delete side.failure;
    const prefix = "parts/" + id + "/run/";
    records.files[prefix + "record-manifest.json"] = pinArchive(path.join(out, prefix));
  }
  records.files["result.json"] = write(path.join(out, "result.json"), result);
  const file = path.join(out, "sharded-request.json");
  const request = json(file);
  delete request.material_kind;
  request.code.sharding = compat.sharding;
  records.files["sharded-request.json"] = write(file, request);
  write(manifest, records);
  const sharded = sample("sharded", out, true);
  const report = check([compatible, sharded], 0);
  assert.deepEqual(report.samples.map(item => item.observed.sharded), [false, true]);
});

test("usage and invalid external manifests exit 2", () => {
  invoke(undefined, 2);
  invoke("relative.json", 2);
  invoke(path.join(root, "missing.json"), 2);
  const malformed = path.join(root, "invalid.json");
  fs.writeFileSync(malformed, "{");
  invoke(malformed, 2);
  check([compatible], 2, 2);
  check([], 2);
  check([compatible, compatible], 2);
  for (const patch of [{ id: " " }, { sharded: 1 }, { entry_version: null }, { record_manifest_sha256: "bad" }]) {
    check([{ ...compatible, ...patch }], 2);
  }
});

test("unavailable samples, links, missing records and digest mismatches fail individually", () => {
  const link = path.join(root, "linked");
  fs.symlinkSync(compatible.path, link, process.platform === "win32" ? "junction" : "dir");
  const empty = fs.mkdtempSync(path.join(root, "empty-"));
  const patches = [{ path: "relative" }, { path: path.join(root, "missing") }, { path: link + path.sep },
    { path: path.join(current, "request.json") }, { path: empty }, { record_manifest_sha256: "0".repeat(64) }];
  const bad = patches.map((patch, i) => ({ ...compatible, id: "bad-" + i, ...patch }));
  const report = check([...bad, compatible], 1);
  assert.deepEqual(report.samples.map(s => s.verdict), [...bad.map(() => "FAIL"), "PASS"]);
  assert.match(report.samples.at(-2).error, /sha256 mismatch/);
});

test("neither a matching current replay nor a shifted fingerprint is a compatible archive", () => {
  const now = sample("current", current);
  const drift = variant("drift", "0".repeat(64));
  const [a, b, c, d] = check([now, drift, { ...compatible, id: "wrong-version", entry_version: "0.4.7" },
    { ...compatible, id: "wrong-shape", sharded: true }], 1).samples;
  assert.equal(a.observed.replay, "match");
  assert.equal(a.observed.compatible_entry_version, null);
  assert.equal(a.checks.retry_refused, false);
  assert.equal(b.checks.record_manifest_sha256, true);
  assert.equal(b.observed.integrity, "ok");
  assert.equal(b.observed.replay, "version_drift");
  assert.equal(c.checks.compatible_entry_version, false);
  assert.equal(d.checks.sharded, false);
  for (const report of [a, b, c, d]) assert.equal(report.verdict, "FAIL");
});
