"use strict";
require("../support/env.js");

const assert = require("node:assert/strict");
const cp = require("node:child_process");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const live = require("../../scripts/review-run.js");
const { validateReview } = require("../../../zcode/scripts/review.js");
const pass = require("./backends/scenarios.json")["both-pass"];

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = file => hash(fs.readFileSync(file));
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file, record) => {
  const bytes = JSON.stringify(record, null, 2) + "\n";
  fs.writeFileSync(file, bytes);
  return hash(bytes);
};
const model = { zcode: "GLM-5.4", mmx: "MiniMax-M4" };
const syntheticEntries = { zcode: hash("synthetic zcode"), mmx: hash("synthetic mmx") };

function copyEntry(root) {
  fs.mkdirSync(root);
  for (const skill of ["zcode", "mmx", "zcode-mmx-review"]) {
    fs.cpSync(path.join(live.SKILLS, skill), path.join(root, skill), { recursive: true });
  }
  return path.join(root, "zcode-mmx-review/scripts/review-run.js");
}

// Both the shard writer and the child verifier capture the budget at module load.
function entry24KiB(root) {
  const entry = copyEntry(root);
  const source = fs.readFileSync(entry, "utf8");
  fs.writeFileSync(entry, source.replace("realAttachmentMaxBytes: 64 * 1024", "realAttachmentMaxBytes: 24 * 1024"));
  assert.deepEqual(require(entry).PLANNING, live.ENTRY_COMPAT["0.5.1"].planning);
  return entry;
}

// Build a current, replayable format-2 archive entirely from fixture bytes.
// No native process, login, network, provider or real sample is involved.
function currentArchive(out, packetBytes, overrides = {}) {
  const runner = overrides.runner ?? live;
  fs.mkdirSync(out);
  const nativeEntries = { ...syntheticEntries, ...overrides.native_entries };
  const inputs = runner.buildRunPacket(packetBytes);
  runner.writeRunInputs(out, { packetBytes, inputs });
  const promptBytes = Buffer.from(inputs.prompt);
  const request = {
    backend: "real", material_kind: overrides.material_kind ?? "content", entry_version: runner.ENTRY_VERSION, model_policy: model, native_entries: nativeEntries,
    planning: runner.PLANNING, timeout_seconds: 20, max_tokens: 1024,
    packet_sha256: hash(packetBytes), material_sha256: hash(inputs.materialBytes),
    evidence_ids_sha256: hash(inputs.idsBytes), prompt_sha256: hash(promptBytes),
    argv: { zcode: ["--max-output-tokens", "1024", "--provider", "fixture-zcode", "--model", model.zcode, "--reasoning-level", "max"],
      mmx: ["--max-tokens", "1024"] },
    provenance_code: { "real-round.js": digest(require.resolve("../../scripts/real-round.js")) },
    adjudication_code: Object.fromEntries(Object.entries(runner.ADJUDICATION_FILES).map(([k, file]) => [k, digest(file)])),
  };
  write(path.join(out, "request.json"), request);
  write(path.join(out, "zcode-model-selection.json"), { model_id: model.zcode, source: "fixture" });
  const executions = {}, evaluated = {};
  const line = inputs.prompt.match(/Shard coverage S-\d+: AC-1/)?.[0];
  const checked = inputs.ids.filter(id => id.startsWith("AC-")).join(", ") || "fixture";
  const summary = "Checked: " + checked + "; Not checkable: none." + (line ? "\n" + line : "");
  for (const side of ["zcode", "mmx"]) {
    const zcode = side === "zcode";
    const file = suffix => path.join(out, side + "-" + suffix);
    const argv = request.argv[side];
    const observed = {
      argv, delivery: { method: zcode ? "attachment" : "messages-file", prompt_sha256: hash(promptBytes) },
      prompt_file_b64: (zcode ? inputs.materialBytes : promptBytes).toString("base64"),
      ...(zcode ? { evidence_ids_file_b64: inputs.idsBytes.toString("base64") } : {}),
    };
    const patch = overrides[side] ?? {};
    const review = { version: 1, summary, findings: [], ...patch.review };
    const text = JSON.stringify(review);
    const receipt = { ...pass[side].receipt, model: model[side], text,
      ...(zcode ? { ...validateReview(text, inputs.ids), requested_reasoning_level: "max" } : {}),
      native_request_budget: { verified: true, blocked: false, attempts: 1, limit: 1, model_request_events: 1,
        ...(zcode ? { model_override: { wire_model_verified: true } } : {}),
        output_limit_verified: true, max_output_tokens: 1024, entry_sha256: nativeEntries[side] },
      ...patch.receipt };
    const stdoutBytes = Buffer.from(patch.receipt === null ? "" : JSON.stringify(receipt)), stderrBytes = Buffer.alloc(0);
    if (zcode) {
      fs.mkdirSync(path.join(out, "zcode-artifacts"));
      fs.writeFileSync(path.join(out, "zcode-artifacts/stderr.log"), stderrBytes);
    }
    fs.writeFileSync(file("stdout.json"), stdoutBytes);
    fs.writeFileSync(file("stderr.log"), stderrBytes);
    const execution = { backend: "real", wrapper: side + "/scripts/" + side + "-chat.js", state: "completed",
      exit_code: 0, signal: null, started_at: "2025-01-01T00:00:00Z", ended_at: "2025-01-01T00:00:01Z",
      argv, env_keys: [], stdout_sha256: hash(stdoutBytes), stderr_sha256: hash(stderrBytes),
      observed_input: write(file("observed-input.json"), observed), ...patch.execution };
    write(file("execution.json"), execution);
    executions[side] = { execution, stdoutBytes, stderrBytes };
    evaluated[side] = runner.evaluateSide(side, { execution, stdoutBytes, observed,
      expected: { ...inputs, backend: "real", promptBytes, argv, requiredModel: model[side], nativeEntry: nativeEntries[side] } });
  }
  const cancelled = Object.values(executions).some(({ execution }) => execution.state === "cancelled");
  const outcome = runner.tally({ cancelled, sides: evaluated });
  const result = runner.writeRunRecords(out, { backend: "real", timeoutSeconds: 20, maxTokens: 1024, request,
    round: { cancelled, outcome, evaluated, executions } });
  const verified = runner.verifyRun(out);
  assert.equal(verified.replay, "match", JSON.stringify(verified));
  return result;
}

// As in the compatibility suite, change the entry fingerprint and re-seal
// every affected record, so code drift is distinct from a broken file digest.
function pinArchive(out, version, fingerprint = live.ENTRY_COMPAT[version]["review-run.js"]) {
  const manifest = path.join(out, "record-manifest.json");
  const records = json(manifest);
  for (const name of ["request.json", "result.json"]) {
    const file = path.join(out, name);
    const record = json(file);
    record.entry_version = version;
    if (name === "request.json") {
      record.adjudication_code["review-run.js"] = fingerprint;
      delete record.material_kind;
      delete record.planning;
    } else {
      for (const side of Object.values(record.providers)) delete side.failure;
    }
    records.files[name] = write(file, record);
  }
  return write(manifest, records);
}

async function currentShardedArchive(t, out, overrides = {}) {
  // Let the real shard writer seal the parent. Replace its only launcher
  // before loading it, and supply each child's records in process.
  const runner = overrides.runner ?? live;
  const modulePath = require.resolve(path.join(runner.SKILLS, "zcode-mmx-review/scripts/sharded-review.js"));
  const nativeEntries = { ...syntheticEntries, ...overrides.native_entries };
  let index = 0;
  const stub = t.mock.method(cp, "spawn", (file, args) => {
    assert.equal(file, process.execPath);
    assert.equal(args[args.indexOf("--material-kind") + 1], "content");
    const out = args[args.indexOf("--out") + 1];
    const patch = overrides.shards?.[index++] ?? {};
    let code = 2;
    if (patch.incomplete) {
      fs.mkdirSync(out);
      if (patch.preflight) write(path.join(out, "preflight.json"), patch.preflight);
    } else {
      code = currentArchive(out, fs.readFileSync(args[args.indexOf("--packet") + 1]),
        { ...patch, runner, native_entries: nativeEntries }).exit_code;
    }
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", code, null));
    return child;
  });
  // Each invocation needs its own captured launcher, even after a previous replay.
  const previous = require.cache[modulePath];
  delete require.cache[modulePath];
  let runShardedReview;
  try { ({ runShardedReview } = require(modulePath)); }
  finally {
    if (previous) require.cache[modulePath] = previous;
    else delete require.cache[modulePath];
    stub.mock.restore();
  }
  const packetBytes = Buffer.from(JSON.stringify({ facts: [{ id: "F1", text: "x".repeat(runner.LIMITS.realAttachmentMaxBytes + 1) }],
    goal: { request: "Check text", acceptance: ["Only x"], acceptance_scope: "per_shard" } }));
  const result = await runShardedReview({ out, packetBytes, maxShards: 2, timeoutSeconds: 20, maxTokens: 1024,
    nativeEntries, materialKind: "content" });
  assert.equal(stub.mock.callCount(), result.shards.length);
  if (!overrides.shards) {
    assert.equal(result.shards.length, 2);
    assert.equal(result.review_gate, "PASS");
  }
  return result;
}

function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort().map(name => {
    const file = path.join(dir, name);
    return [name, fs.lstatSync(file).isDirectory() ? null : digest(file)];
  });
}

module.exports = { copyEntry, entry24KiB, currentArchive, currentShardedArchive, pinArchive, digest, json, write, snapshot };
