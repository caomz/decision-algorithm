#!/usr/bin/env node
"use strict";

// Release-only, read-only replay. The external manifest supplies the trust
// anchor for each record-manifest.json. Never run a review or a retry here.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { strictJson } = require("../../../zcode/scripts/review.js");
const { verifyReviewArchive, runOperation } = require("../../scripts/review-run.js");

const retryRefusal = "retry requires a terminal archive that replays under the matching backend and version";
const repo = path.resolve(__dirname, "../../../..");

function inRepo(file) {
  const relative = path.relative(repo, file);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

function readSamples(file) {
  if (!file || !path.isAbsolute(file)) throw new Error("ZMX_RELEASE_SAMPLES must be an absolute manifest path");
  let manifest;
  try {
    if (inRepo(file) || inRepo(fs.realpathSync.native(file))) throw new Error();
    if (!fs.statSync(file).isFile()) throw new Error();
    manifest = strictJson(new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file)));
  } catch { throw new Error("expected a readable JSON manifest outside the repository"); }
  if (manifest?.format !== 1 || !Array.isArray(manifest.samples) || !manifest.samples.length) {
    throw new Error("expected format 1 with a nonempty samples array");
  }
  const ids = new Set();
  for (const sample of manifest.samples) {
    if (typeof sample?.id !== "string" || !sample.id.trim() || ids.has(sample.id.trim())) {
      throw new Error("sample ids must be nonempty and unique");
    }
    ids.add(sample.id.trim());
    if (typeof sample.entry_version !== "string" || !sample.entry_version.trim() ||
        typeof sample.sharded !== "boolean" || typeof sample.record_manifest_sha256 !== "string" ||
        !/^[a-f0-9]{64}$/i.test(sample.record_manifest_sha256)) {
      throw new Error("expected entry_version, boolean sharded and a 64-hex record_manifest_sha256");
    }
  }
  return manifest.samples;
}

function checkSample(sample) {
  const checks = { directory: false, record_manifest_sha256: false, integrity: false, replay: false,
    exit_code: false, backend: false, sharded: false, compatible_entry_version: false, retry_refused: false };
  const report = { id: sample.id, verdict: "FAIL", checks };
  const fail = error => ({ ...report, error });
  if (typeof sample.path !== "string" || !path.isAbsolute(sample.path)) return fail("sample path must be absolute");
  const directory = path.resolve(sample.path);
  try {
    // A trailing separator must not make lstat follow a final symlink. Nor
    // may normalizing ".." silently substitute a different, existing sample.
    checks.directory = fs.lstatSync(directory).isDirectory() &&
      fs.realpathSync.native(sample.path) === fs.realpathSync.native(directory);
    if (!checks.directory) return fail("expected a real directory, no symlink");
    const file = path.join(directory, "record-manifest.json");
    if (!fs.lstatSync(file).isFile()) return fail("record-manifest.json must be a regular file");
    const digest = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    checks.record_manifest_sha256 = digest === sample.record_manifest_sha256.toLowerCase();
    if (!checks.record_manifest_sha256) return fail("record-manifest.json sha256 mismatch");
  } catch {
    return fail(checks.directory ? "record-manifest.json missing or unreadable" : "missing or inaccessible sample");
  }

  try {
    const verified = verifyReviewArchive(directory);
    // verifyRun omits sharded for a single archive. The sharded verifier sets true.
    const sharded = verified.sharded === undefined ? false : verified.sharded;
    checks.integrity = verified.integrity === "ok";
    checks.replay = verified.replay === "match";
    checks.exit_code = verified.exit_code === 0;
    checks.backend = verified.backend === "real";
    checks.sharded = sharded === sample.sharded;
    checks.compatible_entry_version = verified.compatible_entry_version === sample.entry_version;
    report.observed = { integrity: verified.integrity, replay: verified.replay, exit_code: verified.exit_code,
      backend: verified.backend, sharded, compatible_entry_version: verified.compatible_entry_version ?? null };
  } catch { return fail("archive verification threw"); }

  // runOperation only validates the operation in process. A returned operation
  // or an unrelated exception both fail this check. Neither is dispatched.
  try { runOperation({ backend: "real", retryFrom: directory, retryReason: "release gate" }); }
  catch (error) { checks.retry_refused = error?.message === retryRefusal; }
  if (Object.values(checks).every(Boolean)) report.verdict = "PASS";
  return report;
}

function main() {
  if (process.argv.length !== 2) throw new Error("set ZMX_RELEASE_SAMPLES and run without arguments");
  const samples = readSamples(process.env.ZMX_RELEASE_SAMPLES).map(checkSample);
  const passed = samples.every(sample => sample.verdict === "PASS");
  return { verdict: passed ? "PASS" : "FAIL", exit_code: passed ? 0 : 1, samples };
}

if (require.main === module) {
  let report;
  try { report = main(); }
  catch (error) { report = { verdict: "ERROR", exit_code: 2, error: error.message, samples: [] }; }
  process.stdout.write(JSON.stringify(report) + "\n");
  process.exitCode = report.exit_code;
}
