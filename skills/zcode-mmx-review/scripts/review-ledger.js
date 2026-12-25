#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { strictJson } = require("../../zcode/scripts/review.js");
const { ENTRY_SHA256 } = require("../../zcode/scripts/request-budget.js");
const { readRunStatus } = require("./review-run.js");

const SIDES = ["zcode", "mmx"];
const GATES = ["PASS", "FAIL", "NOT_EVALUATED"];
const RUN_DIRS = new Set(["parts", "coverage", "zcode-artifacts", "tmp"]);
const MAX_JSON = 1024 * 1024;
const FAILURES = Object.freeze([
  ["timeout", "超时"], ["model_drift", "模型漂移"], ["invalid_review", "结构错误"],
  ["shard_evidence_gap", "分片缺证"], ["output_truncated", "输出截断"], ["stream_capped", "原始流超限"],
  ["io_error", "写入失败"], ["cancelled", "取消"], ["provider_error", "传输或供应方错误"],
  ["host_killed", "宿主中断"], ["preflight_failed", "预检失败"], ["other", "其他"],
].map(Object.freeze));

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const token = value => typeof value === "string" && /^[\w.-]{1,128}$/.test(value) ? value : null;
const timestamp = value => typeof value === "string" && /^[\dT:.Z+-]+$/.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
const counts = keys => Object.fromEntries(keys.map(key => [key, 0]));
const perSide = fn => Object.fromEntries(SIDES.map(side => [side, fn(side)]));

function classifySide({ execution, receipt, reason }) {
  const status = token(receipt?.status);
  // Schema diagnostics can quote arbitrary review text after the second colon.
  const parts = typeof reason === "string" ? reason.split(":", 2) : [];
  const detail = status && status !== "ok" ? status : parts.map(token).filter(Boolean).join(":") || null;
  const failed = failure => ({ failure, detail });
  switch (execution?.state) {
    case "timed_out": return failed("timeout");
    case "cancelled": case "not_started": return failed("cancelled");
    case "spawn_error": return failed("other");
  }
  if (execution?.signal) return failed("host_killed");
  if (!object(receipt)) return failed("invalid_review");
  if (["receipt:model_policy_mismatch", "receipt:model_override_mismatch"].includes(reason) ||
      status?.startsWith("model_override_")) return failed("model_drift");
  if (receipt.truncated === true || status === "thinking_budget_exhausted" ||
      ["receipt:stop_reason:max_tokens", "receipt:stop_reason:length"].includes(reason)) return failed("output_truncated");
  switch (status) {
    case "timeout": return failed("timeout");
    case "cancelled": return failed("cancelled");
    case "output_limit": return failed("stream_capped");
    case "io_error": case "capture_error": return failed("io_error");
    case "quota_error": case "api_error": case "auth_error": return failed("provider_error");
    case "review_schema_mismatch": case "schema_mismatch": case "invalid_json":
    case "empty_stdout": case "incomplete": return failed("invalid_review");
  }
  if (receipt.provider_failure?.http_status >= 400 || Number.isInteger(receipt.provider_failure?.provider_error_code) ||
      receipt.http_status >= 400 || receipt.stream_error_detail ||
      ["connect", "await_response_headers", "read_response_body"].includes(receipt.transport_diagnostic?.stage)) {
    return failed("provider_error");
  }
  if (receipt.cli_invoked === false) return failed("preflight_failed");
  if (typeof reason === "string" && /^(receipt:review_schema|receipt:review_gate_mismatch|invalid_receipt)/.test(reason)) {
    return failed("invalid_review");
  }
  return failed("other");
}

function directory(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("expected a directory without links");
  return stat;
}

function fileStat(dir, name) {
  const parts = name.split("/");
  if (parts.some(part => !/^[\w.-]+$/.test(part) || part === "." || part === "..")) throw new Error("invalid record name");
  const base = parts.pop();
  for (const part of parts) {
    dir = path.join(dir, part);
    if (!directory(dir)) return null;
  }
  const stat = fs.lstatSync(path.join(dir, base), { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || (/\.json$/i.test(base) && stat.size > MAX_JSON))) throw new Error("unreadable record");
  return stat;
}

function readObject(dir, name) {
  try {
    const stat = fileStat(dir, name);
    if (!stat) return null;
    const data = strictJson(fs.readFileSync(path.join(dir, name), "utf8"));
    return object(data) ? { name, data, mtime: stat.mtime } : null;
  } catch { return null; }
}

const record = (dir, name) => readObject(dir, name)?.data ?? null;

// readRunStatus also reads records internally, including unfinished children
// and the files named by each manifest. Bound those reads before replay.
function checkStatusInputs(dir) {
  const manifest = fileStat(dir, "record-manifest.json");
  if (manifest) {
    const files = record(dir, "record-manifest.json")?.files;
    if (object(files)) for (const name of Object.keys(files)) if (/\.json$/i.test(name)) fileStat(dir, name);
    if (!fileStat(dir, "sharded-request.json") && !directory(path.join(dir, "coverage"))) return;
    for (const name of ["result.json", "round-end.json", "zcode-model-selection.json",
      "coverage/packet.json", "coverage/coverage-plan.json"]) fileStat(dir, name);
  } else {
    if (fileStat(dir, "preflight.json")) return;
    fileStat(dir, "owner.json");
    for (const side of SIDES) {
      for (const suffix of ["execution", "stdout", "observed-input"]) fileStat(dir, side + "-" + suffix + ".json");
    }
  }
  const parts = path.join(dir, "parts");
  if (!directory(parts)) return;
  for (const id of fs.readdirSync(parts)) {
    if (!/^S-\d{4}$/.test(id)) continue;
    const part = path.join(parts, id);
    if (!directory(part)) continue;
    if (manifest) for (const name of ["packet.json", "dispatch.json", "exit.json"]) fileStat(part, name);
    const run = path.join(part, "run");
    if (directory(run)) checkStatusInputs(run);
  }
}

function recognize(dir, names) {
  for (const name of ["sharded-request.json", "request.json", "record-manifest.json", "preflight.json"]) {
    if (!names.has(name)) continue;
    const source = readObject(dir, name);
    if (!source) continue;
    const { data } = source;
    if (name === "preflight.json") {
      if (data.status !== "preflight_failed" || data.round_status !== "NOT_EVALUATED") continue;
    } else if (name === "record-manifest.json") {
      if (data.backend !== "real") continue;
    } else if (!["real", "fixture"].includes(data.backend) || typeof data.packet_sha256 !== "string") continue;
    return source;
  }
  return null;
}

function rawStream(dir, prefix, receipt) {
  const base = prefix + "zcode-artifacts/";
  try {
    const gz = fileStat(dir, base + "stdout.ndjson.gz");
    if (gz) {
      const bytes = receipt?.raw_stdout?.bytes ?? record(dir, base + "receipt.json")?.raw_stdout?.bytes;
      return { raw_bytes: Number.isInteger(bytes) && bytes >= 0 ? bytes : null, stored_bytes: gz.size };
    }
    const plain = fileStat(dir, base + "stdout.ndjson");
    if (plain) return { raw_bytes: plain.size, stored_bytes: plain.size };
  } catch { /* Optional streams outside the manifest can be unreadable. */ }
  return { raw_bytes: null, stored_bytes: null };
}

function observe(dir, prefix, side, provider, executions) {
  const execution = record(dir, prefix + side + "-execution.json");
  const receipt = record(dir, prefix + side + "-stdout.json");
  const valid = provider?.eligible === true;
  if (execution) {
    const elapsed = Date.parse(timestamp(execution.ended_at)) - Date.parse(timestamp(execution.started_at));
    const launched = ["completed", "timed_out"].includes(execution.state) && receipt?.cli_invoked !== false;
    const requests = receipt?.native_request_budget?.attempts;
    executions.push({ side, seconds: launched && Number.isFinite(elapsed) && elapsed >= 0 ? elapsed / 1000 : null,
      valid, requests: Number.isInteger(requests) ? requests : null,
      ...(side === "zcode" ? rawStream(dir, prefix, receipt) : { raw_bytes: null, stored_bytes: null }) });
  }
  if (valid && GATES.includes(provider.gate)) return { verdict: provider.gate };
  if (!provider) return {};
  return { ...classifySide({ execution, receipt, reason: provider.reason }), ended: Date.parse(timestamp(execution?.ended_at)) };
}

function reduceSide(votes, planned) {
  const gates = votes.map(vote => vote.verdict);
  let verdict = null;
  if (gates.includes("FAIL")) verdict = "FAIL";
  else if (planned > 0 && gates.length === planned && gates.every(Boolean)) {
    verdict = gates.includes("NOT_EVALUATED") ? "NOT_EVALUATED" : "PASS";
  }
  const failed = !verdict && votes.find(vote => vote.failure);
  return { verdict, failure: failed?.failure ?? null, detail: failed?.detail ?? null, ended: failed?.ended };
}

function reasonFor(status, result, sharded, sides, incomplete) {
  const failed = (failure, detail = null) => ({ failure, failure_detail: detail });
  switch (status.status) {
    case "running": case "liveness_unknown": return failed(null);
    case "preflight_failed": return failed("preflight_failed", token(status.reason));
    case "terminal_unconfirmed": return failed("host_killed");
    case "unreadable": case "invalid_archive": return failed("other", status.status);
  }
  if (status.replay === "mismatch") return failed("other", "replay=mismatch");
  if (result?.cancelled === true) return failed("cancelled");
  const { zcode, mmx } = sides;
  if (zcode.verdict && mmx.verdict) {
    return failed(sharded && result.review_gate === "NOT_EVALUATED" ? "shard_evidence_gap" : null);
  }
  const first = !zcode.failure || (mmx.failure && mmx.ended < zcode.ended) ? mmx : zcode;
  if (first.failure) return failed(first.failure, first.detail);
  if (incomplete) return failed(incomplete.failure, incomplete.detail);
  return failed("other");
}

function readAttempt(dir, source, hasManifest, processStart) {
  const { data, name, mtime } = source;
  const sharded = name === "sharded-request.json" || data.sharded === true;
  const owner = record(dir, "owner.json");
  let status;
  try {
    checkStatusInputs(dir);
    status = readRunStatus(dir, { processStart });
  } catch { status = { status: "unreadable" }; }
  let result = null;
  if (status.status === "archived" && status.integrity === "ok" && status.replay !== "mismatch") {
    result = record(dir, "result.json");
    if (!result || (sharded && !Array.isArray(result.shards))) {
      result = null;
      status = { status: "unreadable" };
    }
  }

  // A damaged copy can still identify the same run, but cannot supply a vote.
  const starts = hasManifest ? SIDES.map(side => {
    const prefix = sharded ? "parts/S-0001/run/" : "";
    return timestamp(record(dir, prefix + side + "-execution.json")?.started_at);
  }) : [];
  const earliest = starts.filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const started_at = earliest ?? timestamp(owner?.started_at) ?? mtime.toISOString();
  const ownerKey = Number.isSafeInteger(owner?.pid) && timestamp(owner.started_at) && name !== "preflight.json"
    ? JSON.stringify([owner.pid, owner.started_at]) : null;
  const archiveKey = earliest && typeof data.packet_sha256 === "string"
    ? JSON.stringify([...starts, data.packet_sha256]) : null;

  const votes = perSide(() => []), executions = [];
  let incomplete;
  if (result) {
    for (const part of sharded ? result.shards : [result]) {
      if (sharded && !/^S-\d{4}$/.test(part?.id)) continue;
      const prefix = sharded ? "parts/" + part.id + "/run/" : "";
      if (part.state === "incomplete") {
        const preflight = record(dir, prefix + "preflight.json");
        incomplete = preflight ? { failure: "preflight_failed", detail: token(preflight.reason) } : { failure: "host_killed" };
        continue;
      }
      for (const side of SIDES) votes[side].push(observe(dir, prefix, side, part.providers?.[side], executions));
    }
  } else if (["running", "liveness_unknown", "terminal_unconfirmed"].includes(status.status)) {
    // A wrapper can finish and save its measurements before the parent seals a result.
    const prefixes = sharded ? (status.parts ?? []).filter(part =>
      !["unreadable", "invalid_archive", "preflight_failed"].includes(part.status) && part.replay !== "mismatch")
      .map(part => "parts/" + part.part + "/run/") : [""];
    for (const prefix of prefixes) for (const side of SIDES) observe(dir, prefix, side, null, executions);
  }
  const planned = sharded ? data.shard_count ?? result?.shard_count : 1;
  const sides = perSide(side => reduceSide(votes[side], planned));
  const coverage = ["running", "liveness_unknown"].includes(status.status) ? status.status :
    ["none", "one", "both"][SIDES.filter(side => sides[side].verdict).length];
  const row = {
    dir, started_at, material_kind: token(data.material_kind) ?? "unlabeled", entry_version: token(data.entry_version),
    sharded, status: status.status, coverage, review_gate: GATES.includes(result?.review_gate) ? result.review_gate : null,
    ...reasonFor(status, result, sharded, sides, incomplete),
    sides: perSide(side => {
      const { verdict, failure, detail } = sides[side];
      return { verdict, failure, detail };
    }), executions,
  };
  return { row, archiveKey, ownerKey, trusted: !!result };
}

function localDay(value) {
  const date = new Date(value);
  return [String(date.getFullYear()).padStart(4, "0"), String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0")].join("-");
}

class UsageError extends Error {}

function checkDay(flag, value) {
  if (value === null) return;
  if (!/^\d{4}-\d\d-\d\d$/.test(value) || !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0, 10) !== value) {
    throw new UsageError(flag + " 日期无效，请按 YYYY-MM-DD 填写有效日期，收到 " + value);
  }
}

function checkRoot(value) {
  const root = path.resolve(value);
  let current = path.parse(root).root;
  for (const part of root.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current, { throwIfNoEntry: false }); }
    catch { throw new UsageError("无法检查根目录 " + value); }
    if (!stat) throw new UsageError("根目录不存在 " + value);
    if (stat.isSymbolicLink()) throw new UsageError("根目录路径包含符号链接 " + value + "（链接为 " + current + "）");
    if (!stat.isDirectory()) throw new UsageError("--root 指定的路径不是目录 " + value);
  }
  return root;
}

const byPath = (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
const inside = (dir, parent) => dir === parent || dir.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

function collect(roots, { exclude = [], since = null, until = null, processStart } = {}) {
  if (!roots.length) throw new UsageError("缺少 --root，请至少指定一个根目录");
  checkDay("--since", since);
  checkDay("--until", until);
  if (since && until && since > until) throw new UsageError("--since " + since + " 不能晚于 --until " + until);
  roots = [...new Set(roots.map(checkRoot))].sort(byPath);
  exclude = exclude.map(dir => path.resolve(dir));
  const skipped = { duplicates: 0, fixture: 0, unrecognized_cli: 0, unreadable_dirs: 0 };
  const candidates = [];
  const stack = roots.filter((dir, i) => !roots.slice(0, i).some(parent => inside(dir, parent)));
  while (stack.length) {
    const dir = stack.pop();
    if (exclude.some(parent => inside(dir, parent)) || [".git", "node_modules"].includes(path.basename(dir))) continue;
    let entries;
    try {
      if (!directory(dir)) throw new Error("directory disappeared");
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch { skipped.unreadable_dirs++; continue; }
    const names = new Set(entries.map(entry => entry.name));
    const source = recognize(dir, names);
    // Older independent runs may have been moved under a newer run.
    for (const entry of entries) {
      if (entry.isDirectory() && !(source && RUN_DIRS.has(entry.name))) stack.push(path.join(dir, entry.name));
    }
    if (!source) continue;
    if (source.data.backend === "fixture") { skipped.fixture++; continue; }
    if (source.name === "record-manifest.json" ||
        (source.name !== "preflight.json" && source.data.native_entries?.zcode !== ENTRY_SHA256)) {
      skipped.unrecognized_cli++;
      continue;
    }
    candidates.push(readAttempt(dir, source, names.has("record-manifest.json"), processStart));
  }

  const rows = [], archives = new Set(), owners = new Set();
  candidates.sort((a, b) => b.trusted - a.trusted || byPath(a.row.dir, b.row.dir));
  for (const { row, archiveKey, ownerKey } of candidates) {
    const duplicate = archiveKey ? archives.has(archiveKey) : ownerKey && owners.has(ownerKey);
    if (ownerKey) owners.add(ownerKey);
    if (duplicate) { skipped.duplicates++; continue; }
    if (archiveKey) archives.add(archiveKey);
    const day = localDay(row.started_at);
    if ((!since || day >= since) && (!until || day <= until)) rows.push(row);
  }
  rows.sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at) || byPath(a.dir, b.dir));
  const kinds = [...new Set(rows.map(row => row.material_kind))].sort();
  const by_material_kind = Object.fromEntries(kinds.map(kind => [kind, summarize(rows.filter(row => row.material_kind === kind))]));
  return { roots, exclude, since, until, skipped, total: summarize(rows), by_material_kind, rows };
}

function stats(values) {
  const numbers = values.filter(Number.isFinite).sort((a, b) => a - b);
  const n = numbers.length, rank = p => numbers[Math.ceil(n * p) - 1] ?? null;
  return { n, p50: rank(0.5), p90: rank(0.9), max: numbers.at(-1) ?? null };
}

function summarize(rows) {
  const coverage = counts(["both", "one", "none", "liveness_unknown", "running"]);
  const gates = counts(GATES);
  const empty = () => counts(FAILURES.map(([key]) => key));
  const failures = { attempts: empty(), sides: perSide(empty), other: {} };
  const other = new Map();
  for (const row of rows) {
    coverage[row.coverage]++;
    if (row.status === "archived" && row.review_gate) gates[row.review_gate]++;
    if (row.failure) failures.attempts[row.failure]++;
    if (row.failure === "other") {
      const key = row.failure_detail ?? "unknown";
      other.set(key, (other.get(key) ?? 0) + 1);
    }
    for (const side of SIDES) {
      const failure = row.sides[side].failure;
      if (failure) failures.sides[side][failure]++;
    }
  }
  failures.other = Object.fromEntries(other);
  const executions = rows.flatMap(row => row.executions);
  const runs = perSide(side => executions.filter(run => run.side === side));
  const latency_seconds = perSide(side => ({
    all: stats(runs[side].map(run => run.seconds)),
    valid: stats(runs[side].filter(run => run.valid).map(run => run.seconds)),
  }));
  const requests = perSide(side => runs[side].reduce((sum, run) => sum + (Number.isInteger(run.requests) ? run.requests : 0), 0));
  const raw_bytes = stats(runs.zcode.map(run => run.raw_bytes)), stored_bytes = stats(runs.zcode.map(run => run.stored_bytes));
  return {
    attempts: rows.length, preflight_failed: rows.filter(row => row.status === "preflight_failed").length,
    running: coverage.running, coverage, gates, failures, latency_seconds, requests,
    raw_stream: { n: stored_bytes.n, raw_bytes, stored_bytes },
  };
}

function render({ roots, exclude, since, until, skipped, total, by_material_kind }) {
  const range = since || until ? (since ?? "不限") + " 至 " + (until ?? "不限") : "全部日期";
  const paths = dirs => dirs.map(dir => "`" + dir + "`").join("、");
  const seconds = value => value === null ? "—" : Math.round(value);
  const mb = value => value === null ? "—" : (value / 1_000_000).toFixed(2);
  const lines = ["# ZCode / MMX 复核台账", "",
    "- 时间范围（本地日期，含首尾） " + range,
    "- 扫描范围 " + paths(roots)];
  if (exclude.length) lines.push("- 排除目录 " + paths(exclude));
  const line = (...cells) => lines.push("| " + cells.join(" | ") + " |");
  const table = (labels, textColumns = 1) => {
    lines.push("");
    line(...labels);
    line(...labels.map((_, i) => i < textColumns ? "---" : "---:"));
  };
  lines.push("", "## 不计入的记录与目录");
  table(["重复副本", "假后端", "未识别的 CLI", "读不了的目录"], 0);
  line(skipped.duplicates, skipped.fixture, skipped.unrecognized_cli, skipped.unreadable_dirs);
  lines.push("", "## 尝试与判决覆盖");
  table(["材料分类", "尝试", "预检拦下", "两侧有效", "只有一侧", "都没有", "存活未知", "进行中"]);
  const groups = [["合计", total], ...Object.entries(by_material_kind)];
  for (const [kind, group] of groups) {
    const c = group.coverage;
    line(kind, group.attempts, group.preflight_failed, c.both, c.one, c.none, c.liveness_unknown, group.running);
  }
  lines.push("", "## 失败原因", "", "两侧都失败时取先结束的一侧，时间相同或缺失取 ZCode。");
  table(["原因", "尝试", "ZCode", "MMX"]);
  const { attempts, sides, other } = total.failures;
  for (const [key, label] of FAILURES) {
    const values = [attempts[key], sides.zcode[key], sides.mmx[key]];
    if (values.some(Boolean)) line(label, ...values);
  }
  const details = Object.entries(other).map(([key, n]) => key + " × " + n);
  lines.push("", "其他明细 " + (details.join("、") || "无"));
  lines.push("", "## 耗时（秒）", "", "最长耗时只统计有效票。");
  table(["材料分类", "侧", "全部次数", "全部 p50", "全部 p90", "有效次数", "有效 p50", "有效 p90", "最长"], 2);
  for (const [kind, group] of groups) {
    for (const side of SIDES) {
      const { all, valid } = group.latency_seconds[side];
      line(kind, side === "zcode" ? "ZCode" : "MMX", all.n, seconds(all.p50), seconds(all.p90),
        valid.n, seconds(valid.p50), seconds(valid.p90), seconds(valid.max));
    }
  }
  const { n, raw_bytes, stored_bytes } = total.raw_stream;
  lines.push("", "## 请求次数");
  table(["ZCode", "MMX"], 0);
  line(total.requests.zcode, total.requests.mmx);
  lines.push("", "## ZCode 原始流体积（MB）", "", "共 " + n + " 份，1 MB = 1,000,000 字节。");
  table(["体积", "份数", "p50", "p90", "最大"]);
  line("压缩前", raw_bytes.n, mb(raw_bytes.p50), mb(raw_bytes.p90), mb(raw_bytes.max));
  line("落盘", stored_bytes.n, mb(stored_bytes.p50), mb(stored_bytes.p90), mb(stored_bytes.max));
  const finished = total.attempts - total.running - total.coverage.liveness_unknown;
  if (finished < 20) lines.push("", "样本只有 " + finished + " 次，数字仅供参考");
  return lines.join("\n");
}

function main(args) {
  const roots = [], options = { exclude: [] };
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--json") {
      if (json) throw new UsageError("重复参数 " + flag);
      json = true;
      continue;
    }
    if (!["--root", "--exclude", "--since", "--until"].includes(flag)) throw new UsageError("未知参数 " + flag);
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new UsageError("参数 " + flag + " 缺少值");
    if (flag === "--root") roots.push(value);
    else if (flag === "--exclude") options.exclude.push(value);
    else if (flag === "--since" && !options.since) options.since = value;
    else if (flag === "--until" && !options.until) options.until = value;
    else throw new UsageError("重复参数 " + flag);
  }
  const report = collect(roots, options);
  process.stdout.write((json ? JSON.stringify(report) : render(report)) + "\n");
}

module.exports = { collect, summarize, render, classifySide, FAILURES };
if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    process.stderr.write((error instanceof UsageError ? error.message : "无法生成复核台账") + "\n" +
      "用法  review-ledger.js --root DIR [--root DIR ...] [--exclude DIR ...] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--json]\n");
    process.exitCode = 2;
  }
}
