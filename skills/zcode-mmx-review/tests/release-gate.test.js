"use strict";
const { cleanEnv } = require("./support/env.js");

const { test } = require("node:test");
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const runner = require("../scripts/review-run.js");
const { entry24KiB, currentArchive, currentShardedArchive, pinArchive, digest, json, write, snapshot } = require("./fixtures/real-archive.js");

const gate = require.resolve("./release/real-samples-gate.js");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-gate-"));
const version = "0.5.1";
const compat = runner.ENTRY_COMPAT[version];

function sample(id, dir, sharded = false, entry_version = version) {
  return { id, path: dir, entry_version, sharded,
    record_manifest_sha256: digest(path.join(dir, "record-manifest.json")) };
}
const current = path.join(root, "current");
currentArchive(current, Buffer.from(JSON.stringify({ facts: [{ id: "F1", text: "offline release fixture" }] })));
function variant(id, entry = version, fingerprint) {
  const dir = path.join(root, id);
  fs.cpSync(current, dir, { recursive: true });
  pinArchive(dir, entry, fingerprint);
  return sample(id, dir, false, entry);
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

test("pinned samples replay, refuse retry and stay byte-identical", () => {
  const samples = [compatible, variant("previous", "0.5.0")];
  const before = samples.map(item => snapshot(item.path));
  for (const [i, report] of check(samples, 0).samples.entries()) {
    assert.equal(report.id, samples[i].id);
    assert.equal(report.checks.retry_refused, true);
    assert.ok(Object.values(report.checks).every(Boolean));
    assert.deepEqual(snapshot(samples[i].path), before[i]);
  }
});

test("a real-format sharded archive is checked together with a single archive", async t => {
  const out = path.join(root, "sharded");
  const result = await currentShardedArchive(t, out, { runner: require(entry24KiB(path.join(root, "legacy"))) });
  const manifest = path.join(out, "record-manifest.json");
  const records = json(manifest);
  for (const { id, providers } of result.shards) {
    for (const side of Object.values(providers)) delete side.failure;
    const prefix = "parts/" + id + "/run/";
    records.files[prefix + "record-manifest.json"] = pinArchive(path.join(out, prefix), version);
  }
  records.files["result.json"] = write(path.join(out, "result.json"), result);
  const file = path.join(out, "sharded-request.json");
  const request = json(file);
  delete request.material_kind;
  delete request.entry_version;
  delete request.planning;
  request.code = { sharding: compat.sharding, coverage: compat.coverage };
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
  const drift = variant("drift", version, "0".repeat(64));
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
