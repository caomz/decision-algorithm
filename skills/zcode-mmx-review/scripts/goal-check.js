"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const MAX_TEXT = 8 * 1024 * 1024;
const EXIT = { MET: 0, UNMET: 1, UNVERIFIED: 2 };

function fields(object, allowed, label) {
  if (!object || typeof object !== "object" || Array.isArray(object) ||
      Object.keys(object).some(key => !allowed.includes(key))) {
    throw new Error("invalid " + label);
  }
}

function nonempty(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error("invalid " + label);
}

function validate(manifest) {
  fields(manifest, ["request", "criteria"], "manifest");
  fields(manifest.request, ["locator", "source", "text"], "request");
  for (const key of ["locator", "source", "text"]) nonempty(manifest.request[key], "request." + key);
  if (!Array.isArray(manifest.criteria) || !manifest.criteria.length) throw new Error("missing criteria");
  const ids = new Set();
  for (const criterion of manifest.criteria) {
    fields(criterion, ["id", "requirement", "check"], "criterion");
    nonempty(criterion.id, "criterion id");
    nonempty(criterion.requirement, "requirement");
    if (ids.has(criterion.id)) throw new Error("duplicate criterion id");
    ids.add(criterion.id);
    if (criterion.check === undefined) continue;
    const check = criterion.check;
    fields(check, ["type", "file", "expected", "reference"], "check");
    if (!["sha256", "contains"].includes(check.type)) throw new Error("unknown check type");
    nonempty(check.file, "check file");
    nonempty(check.expected, "expected value");
    if (check.reference !== undefined) {
      if (check.type !== "contains") throw new Error("reference is only supported for literal text");
      nonempty(check.reference, "reference file");
    }
    if (check.type === "sha256" && !/^[a-f0-9]{64}$/.test(check.expected)) throw new Error("invalid sha256");
  }
}

// Read one regular-file version. Moving, unreadable and oversized text evidence
// cannot decide a criterion. Digests can be checked without buffering the artifact.
function snapshot(file, needText) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw new Error("not a regular file");
    if (needText && before.size > MAX_TEXT) throw new Error("text evidence too large");
    const hash = createHash("sha256");
    const chunks = [];
    const buf = Buffer.alloc(65536);
    let total = 0;
    for (;;) {
      const count = fs.readSync(fd, buf, 0, buf.length);
      if (!count) break;
      total += count;
      if (BigInt(total) > before.size) throw new Error("file grew during verification");
      const bytes = buf.subarray(0, count);
      hash.update(bytes);
      if (needText) chunks.push(Buffer.from(bytes));
    }
    const after = fs.statSync(file, { bigint: true });
    if (BigInt(total) !== before.size ||
        ["dev", "ino", "size", "mtimeNs", "ctimeNs"].some(key => before[key] !== after[key])) {
      throw new Error("file changed during verification");
    }
    return {
      identity: before.dev + "/" + before.ino,
      digest: hash.digest("hex"),
      text: needText ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)) : null,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function checkSignature(criterion, directory) {
  const check = criterion.check;
  return JSON.stringify([criterion.requirement, check?.type,
    check && path.resolve(directory, check.file), check?.expected,
    check?.reference && path.resolve(directory, check.reference)]);
}

function readAcceptance(options, manifestIdentity, strictJson) {
  if (options === undefined) return null;
  fields(options, ["acceptanceFile", "acceptanceSha256"], "acceptance options");
  nonempty(options.acceptanceFile, "acceptance file");
  if (typeof options.acceptanceSha256 !== "string" || !/^[a-f0-9]{64}$/.test(options.acceptanceSha256)) {
    throw new Error("an independently supplied acceptance SHA-256 is required");
  }
  const file = path.resolve(options.acceptanceFile);
  const saved = snapshot(file, true);
  if (saved.digest !== options.acceptanceSha256) throw new Error("acceptance digest mismatch");
  if (saved.identity === manifestIdentity) throw new Error("acceptance file must be independent of the submitted manifest");
  const checklist = strictJson(saved.text);
  validate(checklist);
  return { checklist, file, directory: path.dirname(file), digest: saved.digest, identity: saved.identity };
}

function evaluateGoalFile(input, options) {
  const { strictJson } = require("../../zcode/scripts/review.js");
  const file = path.resolve(input);
  const directory = path.dirname(file);
  const definition = snapshot(file, true);
  const manifest = strictJson(definition.text);
  validate(manifest);
  const trusted = readAcceptance(options, definition.identity, strictJson);
  const { request } = manifest;
  let source;
  let sourceError;
  try {
    source = snapshot(path.resolve(directory, request.source), true);
    if ([definition.identity, trusted?.identity].includes(source.identity)) sourceError = "self_referential_request";
    else if (!source.text.includes(request.text)) sourceError = "request_text_not_found";
  } catch {
    sourceError = "request_source_unavailable";
  }

  if (trusted) {
    const bound = trusted.checklist.request;
    if (request.locator !== bound.locator || request.text !== bound.text ||
        path.resolve(directory, request.source) !== path.resolve(trusted.directory, bound.source)) {
      sourceError = "request_differs_from_acceptance";
    }
  }
  const submitted = new Map(manifest.criteria.map(row => [row.id, row]));
  const required = trusted ? trusted.checklist.criteria : manifest.criteria;
  const criteria = required.map(criterion => {
    const { id, requirement } = criterion;
    const row = submitted.get(id);
    const pending = reason => ({ id, requirement, status: "UNVERIFIED", reason });
    if (!row) return pending("mandatory_criterion_omitted");
    if (trusted && checkSignature(criterion, trusted.directory) !== checkSignature(row, directory)) {
      return pending("criterion_differs_from_acceptance");
    }
    const { check } = row;
    if (sourceError) return pending(sourceError);
    if (!request.text.includes(requirement)) return pending("requirement_not_in_request");
    if (!check) return pending("no_evidence");
    const evidenceFile = path.resolve(directory, check.file);
    let actual;
    try {
      actual = snapshot(evidenceFile, check.type === "contains");
    } catch {
      return pending("evidence_unavailable");
    }
    if ([definition.identity, source.identity, trusted?.identity].includes(actual.identity)) return pending("self_referential_evidence");
    let referenceHash;
    if (check.type === "contains") {
      if (check.reference !== undefined) {
        let reference;
        try {
          reference = snapshot(path.resolve(directory, check.reference), true);
        } catch {
          return pending("reference_unavailable");
        }
        if ([actual.identity, definition.identity, trusted?.identity].includes(reference.identity)) return pending("self_referential_reference");
        if (!reference.text.includes(check.expected)) return pending("literal_not_in_reference");
        referenceHash = reference.digest;
      } else if (!requirement.includes(check.expected)) {
        return pending("literal_not_in_requirement");
      }
    }
    const match = check.type === "sha256" ? actual.digest === check.expected : actual.text.includes(check.expected);
    return { id, requirement, status: match ? "MET" : "UNMET", reason: check.type + (match ? "_match" : "_mismatch"),
      evidence_file: evidenceFile, observed_sha256: actual.digest, reference_sha256: referenceHash };
  });
  let goalStatus = "MET";
  if (criteria.some(item => item.status === "UNMET")) goalStatus = "UNMET";
  else if (criteria.some(item => item.status === "UNVERIFIED")) goalStatus = "UNVERIFIED";
  const requiredIds = new Set(required.map(row => row.id));
  return { goal_status: goalStatus, declared_goal_status: trusted ? goalStatus : "UNVERIFIED",
    scope: trusted ? "trusted_acceptance_checklist" : "listed_file_conditions_only",
    acceptance: trusted ? { file: trusted.file, sha256: trusted.digest,
      additional_ids_outside_scope: manifest.criteria.map(row => row.id).filter(id => !requiredIds.has(id)) } : null,
    manifest_sha256: definition.digest,
    request: { ...request, source_sha256: source?.digest ?? null }, criteria };
}

function runGoalCheck(file, options) {
  try {
    if (!file) throw new Error("usage: node goal-check.js <manifest.json> [--acceptance FILE --acceptance-sha256 HEX]");
    const result = evaluateGoalFile(file, options);
    console.log(JSON.stringify(result));
    return EXIT[result.goal_status];
  } catch (error) {
    console.log(JSON.stringify({ goal_status: "UNVERIFIED", declared_goal_status: "UNVERIFIED", error: error.message }));
    return 2;
  }
}

module.exports = { evaluateGoalFile, runGoalCheck };
if (require.main === module) {
  const [file, checklistFlag, acceptanceFile, digestFlag, acceptanceSha256] = process.argv.slice(2);
  if (process.argv.length === 3) process.exitCode = runGoalCheck(file);
  else if (process.argv.length === 7 && checklistFlag === "--acceptance" && digestFlag === "--acceptance-sha256") {
    process.exitCode = runGoalCheck(file, { acceptanceFile, acceptanceSha256 });
  } else process.exitCode = runGoalCheck(null);
}
