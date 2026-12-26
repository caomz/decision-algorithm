#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { strictJson, validateReview } = require("../../../zcode/scripts/review.js");
const { verifyReviewArchive } = require("../../scripts/review-run.js");

// Keep the threshold fixed when the live budget changes.
const previousLimit = 24 * 1024;
const error = message => ({ verdict: "ERROR", exit_code: 2, error: message });
const token = value => typeof value === "string" && /^[\w][\w.:-]{0,127}$/.test(value) ? value : null;

function mentioned(text, count) {
  const ids = new Set();
  const pattern = /\bAC-([1-9]\d*)\b(?:\s*(?:through|to|[-–—至到~～…]|\.{2,3})\s*AC-([1-9]\d*)\b)?/g;
  for (const [, start, end = start] of text.matchAll(pattern)) {
    // Never expand a range beyond the criteria actually supplied.
    const last = Math.min(Number(end), count);
    for (let i = Number(start); i <= last; i++) ids.add("AC-" + i);
  }
  return ids;
}

function structure(receipt, requiredModel, ids, criteria) {
  const { review } = validateReview(receipt.text, ids);
  const [first, second = ""] = review.summary.split(/\r\n?|\n/, 2);
  const prefix = first.startsWith("Checked:");
  const [checkedText, gapsText] = first.split("Not checkable:", 2);
  const checked = mentioned(prefix ? checkedText : "", criteria.length);
  const gaps = mentioned(gapsText ?? (second.startsWith("Not checkable:") ? second : ""), criteria.length);
  const refs = new Set(review.findings.filter(item => item.kind === "evidence_gap").flatMap(item => item.evidence_refs));
  const acceptance = { checked: [], declared_gaps: [], missing: [] };
  for (const id of criteria) {
    if (checked.has(id)) acceptance.checked.push(id);
    else if (gaps.has(id) && refs.has(id)) acceptance.declared_gaps.push(id);
    else acceptance.missing.push(id);
  }
  const modelMatches = receipt.model === requiredModel;
  return { evaluated: true, pass: modelMatches && prefix && !acceptance.missing.length,
    model_matches: modelMatches, checked_prefix: prefix, acceptance };
}

function inputTokens(side, receipt) {
  const values = side === "zcode" ? [receipt?.usage?.inputTokens]
    : [receipt?.input_tokens, receipt?.cache_read_input_tokens, receipt?.cache_creation_input_tokens];
  const counts = values.filter(value => Number.isSafeInteger(value) && value >= 0);
  return counts.length ? counts.reduce((sum, value) => sum + value) : null;
}

function delivery(side, vote, execution, receipt) {
  const pass = vote.eligible === true || ["receipt:model_policy_mismatch", "receipt:model_override_mismatch"].includes(vote.reason);
  const ms = vote.diagnostic?.details?.elapsed_ms ?? (Date.parse(execution.ended_at) - Date.parse(execution.started_at));
  // Schema errors can quote arbitrary review text. Keep only the diagnostic code.
  const reason = vote.reason?.startsWith("receipt:review_schema:") ? "receipt:review_schema" : vote.reason;
  return { pass, seconds: Number.isFinite(ms) && ms >= 0 ? ms / 1000 : null, input_tokens: inputTokens(side, receipt),
    stop_reason: token(receipt?.stop_reason), status: token(receipt?.status) ?? execution.state,
    reason: token(reason) ?? reason?.split(":")[0] ?? null, model: token(receipt?.model) };
}

function judgeProbe(dir) {
  if (typeof dir !== "string" || !path.isAbsolute(dir)) return error("expected an absolute run directory");
  const root = path.resolve(dir);
  try {
    if (!fs.lstatSync(root).isDirectory() || fs.realpathSync.native(dir) !== fs.realpathSync.native(root)) {
      return error("expected a directory without a symlink");
    }
    const verified = verifyReviewArchive(root);
    if (verified.integrity !== "ok" || verified.replay !== "match" || verified.backend !== "real") {
      return error("expected an intact real archive with matching replay");
    }
    if (verified.sharded) return error("expected a single request");
    if (verified.compatible_entry_version) return error("use the entry that wrote this archive");
    const prompt_bytes = fs.statSync(path.join(root, "prompt.txt")).size;
    if (prompt_bytes <= previousLimit) return error("prompt must exceed 24 KiB");
    const read = name => fs.readFileSync(path.join(root, name), "utf8");
    const acceptance = strictJson(read("packet.json")).goal?.acceptance;
    if (!acceptance?.length) return error("expected goal.acceptance");
    const criteria = acceptance.map((_, i) => "AC-" + (i + 1));
    const ids = strictJson(read("evidence-ids.json"));
    const request = strictJson(read("request.json")), result = strictJson(read("result.json"));
    const report = { prompt_bytes, budget_bytes: request.planning.attachment_budget_bytes, delivery: {}, structure: {},
      decision: { round_status: result.round_status, review_gate: result.review_gate } };
    for (const side of ["zcode", "mmx"]) {
      const vote = result.providers[side];
      const execution = strictJson(read(side + "-execution.json"));
      const stdout = read(side + "-stdout.json");
      let receipt;
      try { receipt = strictJson(stdout); } catch { /* A failed delivery can leave an incomplete stream. */ }
      report.delivery[side] = delivery(side, vote, execution, receipt);
      report.structure[side] = report.delivery[side].pass
        ? structure(receipt, request.model_policy[side], ids, criteria)
        : { evaluated: false, pass: false, acceptance: { checked: [], declared_gaps: [], missing: [] } };
      report.decision[side] = { gate: vote.gate };
    }
    const passed = ["zcode", "mmx"].every(side => report.delivery[side].pass && report.structure[side].pass);
    return { verdict: passed ? "PASS" : "FAIL", exit_code: passed ? 0 : 1, ...report };
  } catch {
    return error("archive unavailable or unreadable");
  }
}

function main(args) {
  return args.length === 1 ? judgeProbe(args[0]) : error("expected one absolute run directory");
}

module.exports = { judgeProbe, main };
if (require.main === module) {
  const report = main(process.argv.slice(2));
  process.stdout.write(JSON.stringify(report) + "\n");
  process.exitCode = report.exit_code;
}
