"use strict";
const { cleanEnv } = require("./support/env.js");

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const cli = path.resolve(__dirname, "../scripts/goal-check.js");
const digest = value => createHash("sha256").update(value).digest("hex");

function setup(files) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mac-goal-check-"));
  for (const [name, contents] of Object.entries(files)) {
    fs.writeFileSync(path.join(directory, name), contents, { flag: "wx", mode: 0o600 });
  }
  return directory;
}

function evaluate(request, criteria, files = {}) {
  const directory = setup(files);
  fs.writeFileSync(path.join(directory, "manifest.json"), JSON.stringify({ request, criteria }));
  const processResult = spawnSync(process.execPath, [cli, path.join(directory, "manifest.json")], {
    env: cleanEnv(), encoding: "utf8", timeout: 10000, cwd: os.tmpdir(),
  });
  assert.ifError(processResult.error);
  assert.equal(processResult.signal, null);
  assert.ok(processResult.stdout.trim(), processResult.stderr);
  return { code: processResult.status, result: JSON.parse(processResult.stdout) };
}

const original = { locator: "message:17", text: "A.md 的交付字节与约定一致，B.md 的交付字节与约定一致。", source: "request.txt" };
const accepted = "原有说明\n\n[导航](studio/README.md)\n";
const pin = (id, file, expected) => ({
  id, requirement: file + " 的交付字节与约定一致",
  check: { type: "sha256", file, expected: digest(expected) },
});
const navCriteria = [pin("nav1", "A.md", accepted), pin("nav2", "B.md", accepted)];

test("two exact delivered files satisfy the navigation criteria", () => {
  const { result, code } = evaluate(original, navCriteria, {
    "request.txt": original.text, "A.md": accepted, "B.md": accepted,
  });
  assert.equal(code, 0);
  assert.equal(result.goal_status, "MET");
  assert.deepEqual(result.criteria.map(row => row.status), ["MET", "MET"]);
});

test("changed bytes in an observed deliverable constitute a counterexample", () => {
  const { result } = evaluate(original, navCriteria, {
    "request.txt": original.text, "A.md": accepted, "B.md": "原有说明\n",
  });
  assert.equal(result.goal_status, "UNMET");
  assert.deepEqual(result.criteria.map(row => row.status), ["MET", "UNMET"]);
});

test("candidate PASS leaves unobserved rollout unverified", () => {
  const request = { ...original, text: "candidate.json 的交付字节与约定一致，切换后观察十次运行。" };
  const { result } = evaluate(request, [pin("candidate", "candidate.json", "PASS"), {
    id: "rollout", requirement: "切换后观察十次运行",
  }], { "request.txt": request.text, "candidate.json": "PASS" });
  assert.equal(result.goal_status, "UNVERIFIED");
  assert.deepEqual(result.criteria.map(row => row.status), ["MET", "UNVERIFIED"]);
});

test("a paraphrase in the source cannot authenticate a verbatim user quote", () => {
  const request = { ...original, text: "样例验收要求：在说明文档中保留测试短句。" };
  const { result } = evaluate(request, [{
    id: "quote", requirement: request.text,
    check: { type: "contains", file: "article.txt", expected: request.text },
  }], { "request.txt": "The chart was cramped.", "article.txt": request.text });
  assert.equal(result.goal_status, "UNVERIFIED");
});

test("a single observed timeout leaves the eventual outcome unresolved", () => {
  const request = { ...original, text: "本轮日志观察到超时，验证重试以后的最终结果。" };
  const { result } = evaluate(request, [{
    id: "timeout", requirement: "本轮日志观察到超时",
    check: { type: "contains", file: "run.log", expected: "timeout after 900s", reference: "expected-event.txt" },
  }, { id: "eventual", requirement: "验证重试以后的最终结果" }],
  { "request.txt": request.text, "expected-event.txt": "timeout after 900s", "run.log": "timeout after 900s; existing files retained" });
  assert.deepEqual(result.criteria.map(row => row.status), ["MET", "UNVERIFIED"]);
  assert.equal(result.goal_status, "UNVERIFIED");
});

test("neither empty findings nor malformed receipts replace a missing artifact", () => {
  for (const receipt of ['{"findings":[],"review_gate":"PASS"}', "```invalid review```"]) {
    const { result } = evaluate(original, navCriteria, {
      "request.txt": original.text, "A.md": accepted, "review.json": receipt,
    });
    assert.deepEqual(result.criteria.map(row => row.status), ["MET", "UNVERIFIED"]);
    assert.equal(result.goal_status, "UNVERIFIED");
  }
});

test("empty or duplicate criteria cannot pass vacuously", () => {
  for (const criteria of [[], [navCriteria[0], navCriteria[0]]]) {
    const { code, result } = evaluate(original, criteria, { "request.txt": original.text });
    assert.equal(code, 2);
    assert.equal(result.goal_status, "UNVERIFIED");
  }
});

test("criteria invented by the reviewer do not establish the user's request", () => {
  const { result } = evaluate(original, [pin("irrelevant", "unrelated.md", accepted)],
    { "request.txt": original.text, "unrelated.md": accepted });
  assert.equal(result.goal_status, "UNVERIFIED");
});

test("request text itself cannot serve as proof that the deliverable exists", () => {
  const { result } = evaluate(original, [{
    id: "echo", requirement: original.text,
    check: { type: "contains", file: "request.txt", expected: original.text },
  }], { "request.txt": original.text });
  assert.equal(result.goal_status, "UNVERIFIED");
});

test("literal evidence reports the specific missing or conflicting source", () => {
  const request = { ...original, text: "Include pending in delivery." };
  const files = { "request.txt": request.text, "delivery.txt": "pending", "baseline.txt": "other" };
  for (const [reference, expected, reason] of [
    ["missing.txt", "pending", "reference_unavailable"],
    ["delivery.txt", "pending", "self_referential_reference"],
    ["baseline.txt", "pending", "literal_not_in_reference"],
    [undefined, "ok", "literal_not_in_requirement"],
  ]) {
    const check = { type: "contains", file: "delivery.txt", expected, reference };
    const { code, result } = evaluate(request, [{ id: "copy", requirement: request.text, check }], files);
    assert.equal(code, 2);
    assert.equal(result.criteria[0].reason, reason);
  }
});

test("a separately pinned checklist tracks each mandatory condition", () => {
  const spec = JSON.stringify({ request: original, criteria: navCriteria });
  const directory = setup({ "request.txt": original.text, "A.md": accepted, "B.md": accepted, "approved.json": spec });
  const manifest = path.join(directory, "submitted.json");
  const checklist = path.join(directory, "approved.json");
  function run(criteria, request = original, trustedFile = checklist, fingerprint = digest(spec)) {
    fs.writeFileSync(manifest, JSON.stringify({ request, criteria }));
    const response = spawnSync(process.execPath, [cli, manifest, "--acceptance", trustedFile,
      "--acceptance-sha256", fingerprint], { env: cleanEnv(), encoding: "utf8" });
    return { code: response.status, ...JSON.parse(response.stdout) };
  }
  const all = run(navCriteria);
  assert.equal(all.code, 0);
  assert.equal(all.declared_goal_status, "MET");
  assert.equal(all.scope, "trusted_acceptance_checklist");
  const partial = run(navCriteria.slice(0, 1));
  assert.equal(partial.code, 2);
  assert.equal(partial.criteria[1].reason, "mandatory_criterion_omitted");
  const substituted = run([navCriteria[0], { ...navCriteria[0], id: "nav2" }]);
  assert.equal(substituted.criteria[1].reason, "criterion_differs_from_acceptance");
  assert.equal(substituted.declared_goal_status, "UNVERIFIED");
  assert.equal(run(navCriteria, { ...original, locator: "other" }).criteria[0].reason, "request_differs_from_acceptance");
  assert.equal(run(navCriteria, original, manifest).code, 2);
  assert.equal(run(navCriteria, original, checklist, digest("unapproved")).code, 2);
  fs.writeFileSync(path.join(directory, "B.md"), "unapproved bytes");
  assert.equal(run(navCriteria).declared_goal_status, "UNMET");
});

test("partial unpinned checks never attest the independently declared goal", () => {
  const { result } = evaluate(original, navCriteria.slice(0, 1), { "request.txt": original.text, "A.md": accepted });
  assert.equal(result.goal_status, "MET");
  assert.equal(result.scope, "listed_file_conditions_only");
  assert.equal(result.declared_goal_status, "UNVERIFIED");
});
