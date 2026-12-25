"use strict";
const { cleanEnv } = require("./support/env.js");
const { track, teardown } = require("./support/teardown.js");

const { test, describe, after } = require("node:test");
after(() => teardown());
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const runner = path.resolve(__dirname, "../scripts/review-run.js");
const { SKILLS, ENTRY_COMPAT, buildRunPacket, evaluateSide, tally, verifyRun } = require(runner);
const fixture = path.join(__dirname, "fixtures/native/round-cli.cjs");
const { providerFixture } = require("./fixtures/native/provider-config.cjs");
const mmxBudget = require.resolve("../../mmx/tests/fixtures/native-budget-fixture.cjs");
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));

function setup(scenario, renderedBytes, entrypoint = runner) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zmx-real-offline-"));
  const bin = path.join(dir, "bin");
  const home = path.join(dir, "home");
  const tmp = path.join(dir, "tmp");
  for (const subdir of [bin, home, tmp]) fs.mkdirSync(subdir, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, "scenario.json"), JSON.stringify(scenario));
  const launcher = "#!" + process.execPath + "\nrequire(" + JSON.stringify(fixture) + ").main('zcode', __dirname);\n";
  fs.writeFileSync(path.join(bin, "zcode"), launcher, { mode: 0o700 });
  const response = scenario.mmx === "rate-limit" ? {
    status: 429, headers: { "retry-after": "900" }, body: { error: { code: 1045 } },
  } : null;
  require(mmxBudget).install(bin, fixture, "main", ["mmx", bin], response, scenario.poolResponses);
  const packet = path.join(dir, "packet.json");
  const input = { facts: [{ id: "F1", text: "marker F1 for offline review" }] };
  if (renderedBytes !== undefined) {
    const before = buildRunPacket(Buffer.from(JSON.stringify(input))).prompt;
    input.facts[0].text += "x".repeat(renderedBytes - Buffer.byteLength(before));
    const after = buildRunPacket(Buffer.from(JSON.stringify(input))).prompt;
    assert.equal(Buffer.byteLength(after), renderedBytes);
  }
  fs.writeFileSync(packet, JSON.stringify(input));
  const out = path.join(dir, "run");
  const fakeKeychain = path.join(path.dirname(entrypoint), "../tests/fixtures/native/offline-keychain.cjs");
  const prefix = ["--require", fakeKeychain, "--require", mmxBudget];
  const env = cleanEnv({ PATH: bin, HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, LANG: "C" });
  const provider = providerFixture(home);
  env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = provider.file;
  const args = [...prefix, entrypoint, "run", "--backend", "real", "--packet", packet, "--out", out,
    "--timeout-seconds", "20", "--timeout-reason", "Bounded local fixture"];
  return { bin, out, env, args, entrypoint, provider };
}

function attempts(bin, side) {
  const log = path.join(bin, side + ".attempts");
  return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
}

function assertPrivate(run, child) {
  const absent = bytes => assert.equal(bytes.includes(run.provider.secret), false, "provider secret escaped");
  absent(child.stdout);
  absent(child.stderr);
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else {
        assert.ok(entry.isFile(), "only regular files in archive");
        absent(fs.readFileSync(file));
      }
    }
  }
  walk(run.out);
}

function assertArtifacts(out) {
  const files = json(path.join(out, "record-manifest.json")).files;
  const dir = path.join(out, "zcode-artifacts");
  const request = json(path.join(out, "request.json"));
  assert.equal(request.argv.zcode[request.argv.zcode.indexOf("--output-dir") + 1], dir);
  for (const name of ["receipt.json", "launch.json", "progress.json", "stdout.ndjson", "stderr.log"]) {
    const digest = createHash("sha256").update(fs.readFileSync(path.join(dir, name))).digest("hex");
    assert.equal(files["zcode-artifacts/" + name], digest);
  }
  assert.match(files["zcode-model-selection.json"], /^[a-f0-9]{64}$/);
  assert.equal(fs.existsSync(path.join(dir, "home")), false);
  const receipt = json(path.join(dir, "receipt.json"));
  assert.equal(receipt.artifacts_dir, dir);
  assert.equal(receipt.requested_reasoning_level, "max");
  assert.equal(receipt.effective_reasoning_level, "unknown");
  assert.equal(receipt.auth_link_removed, process.platform === "darwin" ? true : null);
  const home = json(path.join(dir, "launch.json")).scratch_home;
  assert.equal(path.dirname(home), path.resolve(out, "../tmp"));
  assert.match(path.basename(home), /^zcode-home-/);
  assert.ok(fs.statSync(home).isDirectory());
}

function checkRound(run, code, gate, status) {
  const result = json(path.join(run.out, "result.json"));
  assert.equal(result.backend, "real");
  assert.equal(result.round_status, status);
  assert.equal(result.review_gate, gate);
  assert.equal(result.exit_code, code);
  const verified = verify(run);
  assert.equal(verified.status, 0, verified.stdout + verified.stderr);
  assert.equal(JSON.parse(verified.stdout).replay, "match");
  for (const side of ["zcode", "mmx"]) {
    assert.equal(attempts(run.bin, side).length, 1, side + " invocation count, including verify");
  }
  return result;
}

function verify(run) {
  return spawnSync(process.execPath, [run.entrypoint, "verify", "--run", run.out],
    { env: run.env, encoding: "utf8", timeout: 30000 });
}

function runCase(scenario, code, gate, status, renderedBytes) {
  const run = setup(scenario, renderedBytes);
  const child = spawnSync(process.execPath, run.args,
    { env: run.env, encoding: "utf8", timeout: 45000 });
  assert.equal(child.status, code, JSON.stringify({ error: child.error?.message, stdout: child.stdout, stderr: child.stderr }));
  return { run, result: checkRound(run, code, gate, status) };
}

async function cancelHangingRound(t) {
  const run = setup({ zcode: "hang", mmx: "hang" });
  const child = spawn(process.execPath, run.args, { env: run.env, stdio: "ignore" });
  const closed = once(child, "close");
  track(child);
  t.after(() => teardown());
  for (let i = 0; i < 200; i++) {
    if (attempts(run.bin, "zcode").length && attempts(run.bin, "mmx").length) break;
    if (child.exitCode !== null || child.signalCode !== null) break;
    await delay(50);
  }
  for (const side of ["zcode", "mmx"]) assert.equal(attempts(run.bin, side).length, 1, side + " started");
  child.kill("SIGTERM");
  const [code, signal] = await closed;
  assert.equal(signal, null);
  assert.equal(code, 2);
  return run;
}

function retryPriorWith({ side: target, execution: executionPatch, receipt: receiptPatch }) {
  const { run, result } = runCase({}, 0, "PASS", "COMPLETED");
  const file = name => path.join(run.out, name);
  const manifest = json(file("record-manifest.json"));
  const request = json(file("request.json"));
  const packet = buildRunPacket(fs.readFileSync(file("packet.json")));
  function updateRecord(name, record) {
    const bytes = JSON.stringify(record, null, 2) + "\n";
    fs.writeFileSync(file(name), bytes);
    manifest.files[name] = createHash("sha256").update(bytes).digest("hex");
  }

  const executions = {};
  const sides = {};
  for (const side of ["zcode", "mmx"]) {
    const execution = json(file(side + "-execution.json"));
    const receipt = json(file(side + "-stdout.json"));
    // A PASS does not rule out these other retry blockers on either side.
    for (const key of ["termination_warning", "transport_diagnostic", "stream_error_detail", "stream_failure"]) {
      assert.ok(!receipt[key], side + " already has " + key);
    }
    assert.ok(!["held_for_recovery", "release_unverified"].includes(receipt.provider_slot));
    if (side === target) {
      if (receiptPatch) updateRecord(side + "-stdout.json", { ...receipt, ...receiptPatch });
      Object.assign(execution, executionPatch);
      execution.stdout_sha256 = manifest.files[side + "-stdout.json"];
      execution.observed_input = manifest.files[side + "-observed-input.json"];
      updateRecord(side + "-execution.json", execution);
    }
    executions[side] = execution;
    sides[side] = evaluateSide(side, {
      execution,
      stdoutBytes: fs.readFileSync(file(side + "-stdout.json")),
      observed: json(file(side + "-observed-input.json")),
      expected: { ...packet, promptBytes: Buffer.from(packet.prompt), backend: "real",
        argv: request.argv[side], nativeEntry: request.native_entries[side], requiredModel: request.model_policy[side] },
    });
  }
  const cancelled = Object.values(executions).some(({ state }) => state === "cancelled" ||
    (request.operation?.separate_reason && state === "not_started"));
  updateRecord("result.json", { ...result, cancelled, providers: sides, ...tally({ cancelled, sides }) });
  fs.writeFileSync(file("record-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return run;
}

describe("real backend through checkout wrappers and local fake native CLIs", {
  skip: process.platform === "win32" && "POSIX executable fixtures; native Windows launchers have a separate contract",
}, () => {
  test("default, video and explicit overrides preserve the effective timeout and reason", () => {
    const { argsFrom } = require(runner);
    const options = ["run", "--backend", "real", "--packet", "fixture", "--out", "unused"];
    assert.deepEqual(argsFrom(options), argsFrom([...options, "--profile", "default"]));
    assert.equal(argsFrom(options).timeout, 500);
    assert.throws(() => argsFrom([...options, "--profile", "unknown"]), /--profile/);
    assert.throws(() => argsFrom([...options, "--timeout-seconds", "100"]), /--timeout-reason/);
    // The video profile's automatic reason must not satisfy the shortening rule for an explicit limit.
    assert.throws(() => argsFrom([...options, "--profile", "video", "--timeout-seconds", "300"]), /--timeout-reason/);
    for (const [extra, limit, reason] of [
      [[], 900, /^profile=video/],
      [["--timeout-seconds", "800"], 800, undefined],
      [["--timeout-seconds", "20", "--timeout-reason", "my override"], 20, /^my override$/],
    ]) {
      const run = setup({});
      const args = [...run.args.slice(0, -4), "--profile", "video", ...extra];
      const child = spawnSync(process.execPath, args, { env: run.env, encoding: "utf8", timeout: 30000 });
      assertPrivate(run, child);
      assert.equal(child.status, 0);
      const result = checkRound(run, 0, "PASS", "COMPLETED");
      assert.equal(result.timeout_seconds, limit);
      if (reason) assert.match(result.operation.timeout_reason, reason);
      else assert.equal(result.operation?.timeout_reason, undefined);
      const request = json(path.join(run.out, "request.json"));
      assert.equal(request.operation?.timeout_reason, result.operation?.timeout_reason);
      for (const [argv, flag, expected] of [[request.argv.zcode, "--timeout-seconds", limit],
        [request.argv.mmx, "--timeout", limit], [request.argv.mmx, "--wrap-timeout", limit + 30]]) {
        assert.equal(argv[argv.indexOf(flag) + 1], String(expected));
      }
    }
  });

  test("selection checks only the model policy, warns on lower or absent reasoning, and prefers the explicit override", () => {
    const { checkZcodeDefaultModel } = require(runner);
    const box = setup({});
    const { file, selection, config } = box.provider;
    const env = { ...box.env, ZCODE_DATA_BASE_DIR: box.bin };
    for (const value of ["low", undefined]) {
      selection.options.reasoningLevel = value;
      fs.writeFileSync(file, JSON.stringify(config));
      const check = checkZcodeDefaultModel(env);
      assert.equal(check.ok, true);
      assert.equal(check.warning, "zcode_reasoning_level_not_max");
      assert.equal(check.observed.reasoning_level, value ?? null);
      assert.equal(check.observed.source, "env");
    }
    const fallback = checkZcodeDefaultModel({ ZCODE_DATA_BASE_DIR: box.env.HOME });
    assert.equal(fallback.observed.source, "default");
    assert.equal(fallback.ok, true);
  });

  for (const fault of ["mismatch", "missing model", "missing provider", "nested object", "invalid JSON",
    "duplicate key", "bad UTF-8", "oversize", "unavailable"]) {
    test("selection fails before even a native --version invocation: " + fault, () => {
      const box = setup({});
      const { file, config, selection, secret } = box.provider;
      if (fault === "mismatch") selection.modelId = "GLM-5.3-Flash";
      if (fault === "missing model") delete selection.modelId;
      if (fault === "missing provider") delete selection.providerId;
      if (fault === "nested object") selection.options.reasoningLevel = { apiKey: secret };
      let bytes = JSON.stringify(config);
      if (fault === "invalid JSON") bytes = '{"bad":' + secret + '!';
      if (fault === "duplicate key") bytes = bytes.replace('"config":', '"config":{},"config":');
      if (fault === "bad UTF-8") bytes = Buffer.concat([Buffer.from(bytes), Buffer.from([255])]);
      if (fault === "oversize") bytes = bytes.padEnd(1024 * 1024 + 1, " ");
      if (fault === "unavailable") box.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = file + ".absent";
      fs.writeFileSync(file, bytes);
      const flag = path.join(box.bin, "invoked");
      const stub = path.join(box.bin, "zcode");
      fs.writeFileSync(stub, fs.readFileSync(stub, "utf8").replace(/^require\(/m,
        "require('node:fs').writeFileSync(" + JSON.stringify(flag) + ",'started'); require("));
      const child = spawnSync(process.execPath, box.args, { env: box.env, encoding: "utf8", timeout: 30000 });
      assertPrivate(box, child);
      assert.equal(child.status, 2);
      const report = JSON.parse(child.stdout);
      assert.deepEqual(report, json(path.join(box.out, "preflight.json")));
      assert.equal(report.status, "preflight_failed");
      assert.equal(report.reason, fault === "mismatch" ? "zcode_default_model_mismatch" : "zcode_model_selection_unreadable");
      assert.equal(report.observed.source, "env");
      if (fault === "mismatch") assert.equal(report.observed.model_id, "GLM-5.3-Flash");
      assert.equal(report.native_requests, 0);
      assert.equal(fs.existsSync(flag), false);
      for (const side of ["zcode", "mmx"]) assert.equal(attempts(box.bin, side).length, 0);
      assert.deepEqual(fs.readdirSync(box.out), ["preflight.json"]);
    });
  }

  test("selection and nested records replay, reject tampering and reject an internal directory symlink", () => {
    const run = setup({});
    const child = spawnSync(process.execPath, run.args, { env: run.env, encoding: "utf8", timeout: 30000 });
    assertPrivate(run, child);
    assert.equal(child.status, 0);
    checkRound(run, 0, "PASS", "COMPLETED");
    assertArtifacts(run.out);
    const { checked_at, ...observed } = json(path.join(run.out, "zcode-model-selection.json"));
    assert.ok(Number.isFinite(Date.parse(checked_at)));
    assert.deepEqual(observed, { source: "env", provider_id: "bigmodel-api", model_id: "GLM-5.4", reasoning_level: "max" });
    for (const name of ["zcode-model-selection.json", "zcode-artifacts/progress.json"]) {
      const file = path.join(run.out, name);
      const original = fs.readFileSync(file);
      fs.appendFileSync(file, " ");
      assert.equal(JSON.parse(verify(run).stdout).integrity, "corrupt");
      fs.writeFileSync(file, original);
    }
    const dir = path.join(run.out, "zcode-artifacts");
    fs.renameSync(dir, dir + "-moved");
    fs.symlinkSync("zcode-artifacts-moved", dir);
    assert.equal(JSON.parse(verify(run).stdout).integrity, "corrupt");
  });

  function archivedRun(run, version, code, withSelection = version === "0.5.0") {
    const legacy = fs.mkdtempSync(run.out + "-legacy-");
    const manifest = json(path.join(run.out, "record-manifest.json"));
    const files = {};
    for (const name of Object.keys(manifest.files)) {
      if (!withSelection && name === "zcode-model-selection.json") continue;
      if (version !== "0.5.0" && name.startsWith("zcode-artifacts/")) continue;
      let bytes = fs.readFileSync(path.join(run.out, name));
      if (name === "request.json" || name === "result.json") {
        const record = JSON.parse(bytes);
        record.entry_version = version;
        if (name === "request.json") Object.assign(record.adjudication_code, code);
        bytes = JSON.stringify(record);
      }
      const file = path.join(legacy, name);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, bytes);
      files[name] = createHash("sha256").update(bytes).digest("hex");
    }
    fs.writeFileSync(path.join(legacy, "record-manifest.json"), JSON.stringify({ ...manifest, files }));
    return legacy;
  }

  for (const version of ["0.4.7", "0.5.0"]) {
    test(`verified ${version} records replay but cannot authorize a retry`, () => {
      const { run } = runCase({}, 0, "PASS", "COMPLETED");
      assert.equal(verifyRun(run.out).compatible_entry_version, undefined);
      const legacy = archivedRun(run, version, { "review-run.js": ENTRY_COMPAT[version]["review-run.js"] });
      const files = json(path.join(legacy, "record-manifest.json")).files;
      assert.equal(Object.hasOwn(files, "zcode-model-selection.json"), version === "0.5.0");
      const verified = verify({ ...run, out: legacy });
      assert.equal(verified.status, 0, verified.stdout + verified.stderr);
      const replay = JSON.parse(verified.stdout);
      assert.equal(replay.replay, "match");
      assert.equal(replay.compatible_entry_version, version);

      const next = run.out + "-retry";
      const args = [...run.args, "--retry-from", legacy, "--retry-reason", "local fixture"];
      args[args.indexOf("--out") + 1] = next;
      const attempt = spawnSync(process.execPath, args, { env: run.env, encoding: "utf8", timeout: 30000 });
      assert.equal(attempt.status, 2, attempt.stdout + attempt.stderr);
      assert.match(attempt.stderr, /retry requires a terminal archive that replays under the matching backend and version/);
      for (const side of ["zcode", "mmx"]) assert.equal(attempts(run.bin, side).length, 1, side);
      assert.equal(fs.existsSync(next), false);
    });
  }

  test("old entries require the exact version, fingerprint, manifest and judge files", () => {
    const { run } = runCase({}, 0, "PASS", "COMPLETED");
    const v047 = ENTRY_COMPAT["0.4.7"]["review-run.js"];
    const v050 = ENTRY_COMPAT["0.5.0"]["review-run.js"];
    const changed = hash => (hash[0] === "0" ? "1" : "0") + hash.slice(1);
    for (const [version, entry, withSelection] of [
      ["0.4.7", changed(v047)], ["0.5.0", changed(v050)], ["0.4.6", v047],
      ["0.4.7", v050], ["0.5.0", v047, false], ["0.4.7", v047, true], [["0.4.7"], v047],
    ]) {
      const dir = archivedRun(run, version, { "review-run.js": entry }, withSelection);
      const replay = verifyRun(dir);
      assert.equal(replay.exit_code, 2, JSON.stringify({ version, entry, withSelection }));
      assert.equal(replay.replay, "version_drift");
      assert.deepEqual(replay.drifted, ["review-run.js"]);
    }
    for (const name of ["review.js", "review-v1.schema.json"]) {
      const dir = archivedRun(run, "0.5.0", { "review-run.js": v050, [name]: changed(ENTRY_COMPAT["0.5.0"][name]) });
      const replay = verifyRun(dir);
      assert.equal(replay.exit_code, 2);
      assert.equal(replay.replay, "version_drift");
      assert.deepEqual(replay.drifted, [name]);
    }
  });

  test("runtime doctor validates both local launch chains without starting either CLI", () => {
    const box = setup({});
    const prefix = box.args.slice(0, box.args.indexOf(runner));
    // Exercise the real CLI wiring; box.env points ZCode at the fixture provider file.
    const checked = spawnSync(process.execPath, [...prefix, runner, "doctor", "--runtime", "--json"], {
      env: box.env, encoding: "utf8", timeout: 30000,
    });
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
    const report = JSON.parse(checked.stdout);
    assert.equal(report.status, "ok");
    assert.deepEqual(report.profiles, { default: 500, video: 900 });
    assert.deepEqual(report.checks.find(c => c.name === "zcode:default_model"), {
      name: "zcode:default_model", ok: true,
      observed: { source: "env", provider_id: "bigmodel-api", model_id: "GLM-5.4", reasoning_level: "max" },
    });
    assert.ok(!(checked.stdout + checked.stderr).includes(box.provider.secret));
    assert.equal(report.mode, "runtime_preflight");
    assert.deepEqual(report.timeouts.standalone, { zcode: 1200, mmx_request: 500, mmx_wrapper: 530 });
    assert.deepEqual(report.timeouts.unified, { zcode: 500, mmx_request: 500, mmx_wrapper: 530, parent_seconds: 595 });
    for (const side of ["zcode", "mmx"]) {
      const check = report.checks.find(candidate => candidate.name === "runtime:" + side);
      assert.equal(check.ok, true);
      assert.equal(check.cli_invoked, false);
      assert.equal(attempts(box.bin, side).length, 0);
    }
  });

  test("real round records exact model identities and excludes same-family substitutes", () => {
    const models = { zcode: "GLM-5.4", mmx: "MiniMax-M4" };
    const { run: baseline, result } = runCase({}, 0, "PASS", "COMPLETED");
    assert.deepEqual(json(path.join(baseline.out, "request.json")).model_policy, models);
    assert.deepEqual(result.model_policy, models);
    for (const side of ["zcode", "mmx"]) {
      assert.equal(result.providers[side].model, models[side]);
      const alternate = models[side] + "-offline-substitute";
      const { result: wrong } = runCase({ [side + "Model"]: alternate }, 2, "NOT_EVALUATED", "NOT_EVALUATED");
      const provider = wrong.providers[side];
      assert.equal(provider.eligible, false);
      assert.equal(provider.model, alternate);
      assert.equal(provider.material_bound, true);
      assert.equal(provider.reason, "receipt:model_policy_mismatch");
      assert.equal(provider.gate, null);
      assert.equal(wrong.independent, false);
      assert.equal(wrong.providers[side === "zcode" ? "mmx" : "zcode"].eligible, true);
    }
  });

  test("verify rejects a missing/widened exact model policy even when archive hashes are regenerated", () => {
    const { run } = runCase({}, 0, "PASS", "COMPLETED");
    const file = name => path.join(run.out, name);
    const manifest = json(file("record-manifest.json"));
    for (const [name, edit] of [
      ["request.json", record => delete record.model_policy],
      ["request.json", record => { record.model_policy.zcode = "GLM-substitute"; }],
      ["result.json", record => { record.model_policy.mmx = "MiniMax-substitute"; }],
    ]) {
      const original = fs.readFileSync(file(name));
      const record = JSON.parse(original);
      edit(record);
      const bytes = Buffer.from(JSON.stringify(record, null, 2) + "\n");
      fs.writeFileSync(file(name), bytes);
      const patched = { ...manifest, files: { ...manifest.files, [name]: createHash("sha256").update(bytes).digest("hex") } };
      fs.writeFileSync(file("record-manifest.json"), JSON.stringify(patched));
      const verified = verify(run);
      assert.equal(verified.status, 2, verified.stdout + verified.stderr);
      const replay = JSON.parse(verified.stdout);
      assert.equal(replay.integrity, "ok");
      assert.equal(replay.replay, "mismatch");
      assert.ok(replay.problems.some(problem => problem.includes("model_policy")));
      fs.writeFileSync(file(name), original);
      fs.writeFileSync(file("record-manifest.json"), JSON.stringify(manifest));
    }
    assert.equal(verify(run).status, 0);
  });

  test("an incompatible pinned fixture prevents both model calls before dispatch", () => {
    const run = setup({});
    const stub = path.join(run.bin, "zcode");
    const original = fs.readFileSync(stub, "utf8");
    fs.writeFileSync(stub, original.replace(/^require\(/m, "if(process.argv.includes('--version')) process.stdout.write('0.17.2'); else require("));
    const child = spawnSync(process.execPath, run.args, { env: run.env, encoding: "utf8", timeout: 30000 });
    assert.equal(child.status, 2);
    const result = json(path.join(run.out, "preflight.json"));
    assert.equal(result.side, "zcode");
    assert.equal(result.reason, "unsupported_cli");
    assert.equal(result.native_requests, 0);
    assert.equal(result.version_probe.version, "0.17.2");
    for (const side of ["zcode", "mmx"]) assert.equal(attempts(run.bin, side).length, 0);
  });

  test("a simulated 45s version check precedes both full per-side deadlines", () => {
    const run = setup({});
    const trace = path.join(run.bin, "timing.log");
    const preload = path.join(run.bin, "timing.cjs");
    fs.writeFileSync(preload, `
      const cp = require("node:child_process");
      const append = event => require("node:fs").appendFileSync(${JSON.stringify(trace)}, JSON.stringify(event) + "\\n");
      const sync = cp.spawnSync, spawn = cp.spawn, timer = global.setTimeout;
      const isolated = opts => ({ ...opts, env: {
        HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
        TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP, ...opts?.env,
      } });
      let clock = 0;
      cp.spawnSync = (file, args, opts) => {
        const result = sync(file, args, isolated(opts));
        if (args.includes("--version")) { clock += 45000; append(["version", clock]); }
        return result;
      };
      cp.spawn = (file, args, opts) => {
        if (args.some(s => s.endsWith("-chat.js"))) append(["launch", clock]);
        return spawn(file, args, isolated(opts));
      };
      global.setTimeout = (callback, ms, ...args) => {
        if (ms >= 500000) append(["deadline", clock + ms]);
        return timer(callback, ms, ...args);
      };
    `);
    const argv = ["--require", preload, ...run.args];
    argv[argv.indexOf("--timeout-seconds") + 1] = "500";
    const child = spawnSync(process.execPath, argv, { env: run.env, encoding: "utf8", timeout: 30000 });
    assert.equal(child.status, 0, child.stderr);
    const events = fs.readFileSync(trace, "utf8").trim().split("\n").map(s => JSON.parse(s));
    assert.deepEqual(events, [["version", 45000], ["launch", 45000], ["deadline", 640000],
      ["launch", 45000], ["deadline", 640000]]);
    checkRound(run, 0, "PASS", "COMPLETED");
  });

  test("missing change evidence stops before dispatch", () => {
    const run = setup({});
    const child = spawnSync(process.execPath, [...run.args, "--require-evidence", "change"], {
      env: run.env, encoding: "utf8", timeout: 30000,
    });
    assert.equal(child.status, 2);
    assert.match(child.stderr, /missing required v2 review evidence/);
    assert.equal(fs.existsSync(run.out), false);
    for (const side of ["zcode", "mmx"]) assert.equal(attempts(run.bin, side).length, 0);
  });

  test("a real round applies the MMX profile ceiling and preserves smaller caller budgets", () => {
    const skills = fs.mkdtempSync(path.join(os.tmpdir(), "zmx-real-profile-"));
    for (const skill of ["zcode", "mmx", "zcode-mmx-review"]) {
      fs.cpSync(path.join(SKILLS, skill), path.join(skills, skill), { recursive: true });
    }
    const profile = path.join(skills, "mmx", "profiles", "local.json");
    fs.writeFileSync(profile, JSON.stringify({ ...json(profile), model: "MiniMax-M4", max_tokens: 262144 }));
    const entrypoint = path.join(skills, "zcode-mmx-review", "scripts", "review-run.js");

    for (const [callerLimit, mmxLimit] of [[undefined, 262144], [32768, 32768]]) {
      const run = setup({}, undefined, entrypoint);
      if (callerLimit !== undefined) run.args.push("--max-tokens", String(callerLimit));
      const child = spawnSync(process.execPath, run.args, { env: run.env, encoding: "utf8", timeout: 45000 });
      assert.equal(child.status, 0, child.stdout + child.stderr);

      const result = checkRound(run, 0, "PASS", "COMPLETED");
      assert.equal(result.providers.mmx.eligible, true);
      const request = json(path.join(run.out, "request.json"));
      assert.equal(request.zcode_version_probe.version, "0.17.1");
      const zcodeLimit = callerLimit ?? 524288;
      assert.equal(request.max_tokens, zcodeLimit);
      const tokenArg = (argv, flag) => argv[argv.indexOf(flag) + 1];
      assert.equal(tokenArg(request.argv.zcode, "--max-output-tokens"), String(zcodeLimit));
      assert.equal(tokenArg(request.argv.mmx, "--max-tokens"), String(mmxLimit));
      const native = json(path.join(run.bin, "mmx-delivery.json"));
      assert.equal(tokenArg(native.argv, "--max-tokens"), String(mmxLimit));
      const receipt = json(path.join(run.out, "mmx-stdout.json"));
      assert.equal(receipt.requested_model, "MiniMax-M4");
      assert.equal(receipt.native_request_budget.max_output_tokens, mmxLimit);
      assert.equal(receipt.native_request_budget.output_limit_verified, true);
    }
  });

  test("status exposes a settled side before the other side closes", { timeout: 45000 }, async t => {
    const run = setup({ mmx: "hang" });
    const child = spawn(process.execPath, run.args, { env: run.env, stdio: "ignore" });
    const closed = once(child, "close");
    track(child);
    t.after(() => teardown());
    for (let i = 0; i < 200 && !fs.existsSync(path.join(run.out, "zcode-execution.json")); i++) await delay(30);
    const status = () => {
      const result = spawnSync(process.execPath, [runner, "status", "--run", run.out], {
        env: run.env, encoding: "utf8", timeout: 30000,
      });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const interim = status();
    assert.equal(interim.status, "running");
    assert.equal(interim.sides.zcode.state, "completed");
    assert.equal(interim.sides.zcode.receipt_status, "ok");
    assert.equal(interim.retry_allowed, false);
    child.kill("SIGTERM");
    await closed;
    assert.equal(status().status, "archived");
    assert.equal(json(path.join(run.out, "result.json")).goal_status, "UNVERIFIED");
  });
  test("runtime preflight failure leaves only a zero-request diagnostic", () => {
    const run = setup({});
    const child = spawnSync(process.execPath, run.args, {
      env: { ...run.env, PATH: "" }, encoding: "utf8", timeout: 30000,
    });
    assert.equal(child.status, 2);
    const result = json(path.join(run.out, "preflight.json"));
    assert.equal(result.native_requests, 0);
    assert.equal(result.round_status, "NOT_EVALUATED");
    assert.equal(result.review_gate, "NOT_EVALUATED");
    assert.equal(fs.existsSync(path.join(run.out, "result.json")), false);
    for (const side of ["zcode", "mmx"]) assert.equal(attempts(run.bin, side).length, 0);
  });

  test("separate dispatch reuses live material binding and the same replayed vote", () => {
    const run = setup({ mmx: "wait-for-zcode-stdout" });
    const child = spawnSync(process.execPath, [...run.args, "--separate-reason", "Fixture sequential dispatch"], {
      env: run.env, encoding: "utf8", timeout: 45000,
    });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    const result = checkRound(run, 0, "PASS", "COMPLETED");
    assert.equal(result.operation.separate_reason, "Fixture sequential dispatch");
    assertArtifacts(run.out);
    assert.equal(result.operation.timeout_reason, "Bounded local fixture");
    const packet = buildRunPacket(fs.readFileSync(path.join(run.out, "packet.json")));
    const request = json(path.join(run.out, "request.json"));
    for (const side of ["zcode", "mmx"]) {
      assert.equal(result.providers[side].material_bound, true);
      const details = {
        execution: json(path.join(run.out, side + "-execution.json")),
        observed: json(path.join(run.out, side + "-observed-input.json")),
        stdoutBytes: fs.readFileSync(path.join(run.out, side + "-stdout.json")),
        expected: { ...packet, promptBytes: Buffer.from(packet.prompt), backend: "real", argv: request.argv[side], nativeEntry: request.native_entries[side] },
      };
      assert.equal(evaluateSide(side, details).eligible, true);
      if (side === "mmx") assert.equal(evaluateSide(side, { ...details, observed: null }).reason, "binding:unobserved");
    }
  });

  test("a revised round links both previous hashes and retains the original bytes", () => {
    const { run } = runCase({}, 0, "PASS", "COMPLETED");
    const fields = ["record-manifest.json", "result.json"];
    const originals = fields.map(file => fs.readFileSync(path.join(run.out, file)));
    const next = run.out + "-next";
    const args = [...run.args];
    args[args.indexOf("--out") + 1] = next;
    const packetFile = args[args.indexOf("--packet") + 1];
    fs.writeFileSync(packetFile, JSON.stringify({ facts: [{ id: "F1", text: "revised evidence F1" }] }));
    const child = spawnSync(process.execPath, [...args, "--retry-from", run.out, "--retry-reason", "Reviewed new evidence"], {
      env: run.env, encoding: "utf8", timeout: 45000,
    });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    const operation = json(path.join(next, "result.json")).operation;
    assert.deepEqual(operation.retry, {
      reason: "Reviewed new evidence",
      previous_manifest_sha256: createHash("sha256").update(originals[0]).digest("hex"),
      previous_result_sha256: createHash("sha256").update(originals[1]).digest("hex"),
    });
    for (const [i, file] of fields.entries()) assert.deepEqual(fs.readFileSync(path.join(run.out, file)), originals[i]);
    assert.equal(verify({ ...run, out: next }).status, 0);
    assertArtifacts(next);
  });

  for (const row of [
    { name: "R1718 result.cancelled", cancelled: true },
    { name: "R1723 execution.state=timed_out", side: "zcode", execution: { state: "timed_out" } },
    { name: "R1723 completed execution.signal=SIGTERM", side: "mmx", execution: { signal: "SIGTERM" } },
    { name: "R1726 receipt.status=timeout", side: "zcode", receipt: { status: "timeout" } },
    { name: "R1726 receipt.status=cancelled", side: "mmx", receipt: { status: "cancelled" } },
    { name: "R1726 receipt.termination_warning", side: "mmx",
      receipt: { termination_warning: "Process-tree termination could not be confirmed." } },
    { name: "R1727 receipt.transport_diagnostic", side: "mmx",
      receipt: { transport_diagnostic: { stage: "wrapper", classification: "wrapper_deadline" } } },
    { name: "R1727 receipt.stream_error_detail", side: "mmx", receipt: { stream_error_detail: "upstream_error_event" } },
    { name: "R1727 receipt.stream_failure", side: "mmx",
      receipt: { stream_failure: { phase: "before_message", provider_error_code: 2056 } } },
    { name: "R1728 receipt.provider_slot=held_for_recovery", side: "mmx", receipt: { provider_slot: "held_for_recovery" } },
    { name: "R1728 receipt.provider_slot=release_unverified", side: "mmx", receipt: { provider_slot: "release_unverified" } },
    { name: "R1729-1730 receipt.cli_invoked api_error without HTTP or provider error code", side: "zcode",
      receipt: { cli_invoked: true, status: "api_error", provider_failure: { http_status: null, provider_error_code: null } } },
  ]) {
    test(`retry-from rejects ${row.name} (${row.side ?? "both"})`, { timeout: 45000 }, async t => {
      const run = row.cancelled ? await cancelHangingRound(t) : retryPriorWith(row);
      const verified = verify(run);
      assert.equal(verified.status, 0, verified.stdout + verified.stderr);
      const replay = JSON.parse(verified.stdout);
      assert.equal(replay.backend, "real");
      assert.equal(replay.replay, "match");
      assert.equal(replay.compatible_entry_version, undefined);
      assert.equal(replay.replayed.cancelled, Boolean(row.cancelled));

      const fields = ["record-manifest.json", "result.json"];
      const originals = fields.map(name => fs.readFileSync(path.join(run.out, name)));
      const counts = () => ({ zcode: attempts(run.bin, "zcode").length, mmx: attempts(run.bin, "mmx").length });
      const before = counts();
      const next = run.out + "-retry";
      const args = [...run.args, "--retry-from", run.out, "--retry-reason", "Offline retry check"];
      args[args.indexOf("--out") + 1] = next;
      const child = spawnSync(process.execPath, args, { env: run.env, encoding: "utf8", timeout: 45000 });
      assert.equal(child.status, 2, child.stdout + child.stderr);
      assert.match(child.stderr, row.cancelled ? /cancelled requests require resolution before any retry/ :
        /prior provider request outcome is unknown/);
      assert.deepEqual(counts(), before);
      assert.equal(fs.existsSync(next), false);
      for (const [i, name] of fields.entries()) assert.deepEqual(fs.readFileSync(path.join(run.out, name)), originals[i]);
    });
  }

  test("a non-retryable ZCode 429 prevents archive replay to either provider", () => {
    const { run } = runCase({ zcode: "non-retryable-quota" }, 2, "NOT_EVALUATED", "NOT_EVALUATED");
    const receipt = json(path.join(run.out, "zcode-stdout.json"));
    assert.equal(receipt.provider_failure.http_status, 429);
    assert.equal(receipt.provider_failure.retryable, false);
    const args = [...run.args];
    args[args.indexOf("--out") + 1] += "-next";
    const child = spawnSync(process.execPath, [...args, "--retry-from", run.out, "--retry-reason", "fixture refusal"],
      { env: run.env, encoding: "utf8", timeout: 45000 });
    assert.equal(child.status, 2);
    assert.match(child.stderr, /non-retryable/);
    for (const side of ["zcode", "mmx"]) assert.equal(attempts(run.bin, side).length, 1);
  });

  test("the archived native Retry-After prevents an early retry of either side", () => {
    const { run, result } = runCase({ mmx: "rate-limit" }, 2, "NOT_EVALUATED", "NOT_EVALUATED");
    const receipt = json(path.join(run.out, "mmx-stdout.json"));
    assert.equal(receipt.provider_failure.http_status, 429);
    assert.equal(receipt.provider_failure.provider_error_code, 1045);
    assert.equal(receipt.provider_failure.retry_after_seconds, 900);
    assert.equal(result.providers.mmx.diagnostic.details.retry_after_seconds, 900);
    const next = run.out + "-next";
    const args = [...run.args];
    args[args.indexOf("--out") + 1] = next;
    const child = spawnSync(process.execPath, [...args, "--retry-from", run.out, "--retry-reason", "check backoff"], {
      env: run.env, encoding: "utf8", timeout: 45000,
    });
    assert.equal(child.status, 2);
    assert.match(child.stderr, /Retry-After has not been satisfied/);
    assert.equal(fs.existsSync(next), false);
    for (const side of ["zcode", "mmx"]) assert.equal(attempts(run.bin, side).length, 1);
  });

  test("both eligible votes match a single packet and replay detects edits", () => {
    const { run, result } = runCase({}, 0, "PASS", "COMPLETED", 24576);
    assert.equal(result.independent, true);
    for (const side of ["zcode", "mmx"]) {
      assert.equal(result.providers[side].eligible, true);
      assert.equal(result.providers[side].material_bound, true);
    }
    const prompt = fs.readFileSync(path.join(run.out, "prompt.txt"), "utf8");
    assert.equal(json(path.join(run.bin, "mmx-delivery.json")).user_content, prompt);
    const receipt = json(path.join(run.out, "zcode-stdout.json"));
    const delivery = json(path.join(receipt.artifacts_dir, "work", "fake-cli-dump.jsonl"));
    assert.equal(delivery.attach_contents_b64.length, 1);
    assert.equal(Buffer.from(delivery.attach_contents_b64[0], "base64").toString("utf8"), prompt);
    assert.ok(delivery.argv.every(arg => !arg.includes("marker F1 for offline review")));

    fs.appendFileSync(path.join(run.out, "material.txt"), "altered");
    const tampered = verify(run);
    assert.equal(tampered.status, 2);
    assert.equal(JSON.parse(tampered.stdout).integrity, "corrupt");
    for (const side of ["zcode", "mmx"]) assert.equal(attempts(run.bin, side).length, 1);
  });

  test("a rendered attachment one byte over 24 KiB rejects before either CLI or archive creation", () => {
    const run = setup({}, 24577);
    const child = spawnSync(process.execPath, run.args, { env: run.env, encoding: "utf8", timeout: 30000 });
    assert.equal(child.status, 2, child.stdout + child.stderr);
    assert.equal(fs.existsSync(run.out), false);
    for (const side of ["zcode", "mmx"]) assert.equal(attempts(run.bin, side).length, 0);
  });

  test("Mac real entry rotates only after confirmed rejection and archives one eligible MMX vote",
    { skip: process.platform !== "darwin" }, () => {
    const quota = code => ({ body: { base_resp: { status_code: code } } });
    const rate = { status: 429, body: { error: { code: 1045 } } };
    const cases = [
      { responses: [quota(1028), null], count: 2, exit: 0, reason: "quota_exhausted" },
      { responses: [{ status: 400, body: { error: { code: 2067 } } }, null], count: 2, exit: 0, reason: "quota_exhausted" },
      { responses: [quota(1004), null], count: 2, exit: 0, reason: "authentication" },
      { responses: [quota(2062), null], count: 2, exit: 0, reason: "rate_limit" },
      { responses: [{ status: 401 }, rate, null], count: 3, exit: 0, reason: "authentication" },
      { responses: [rate, quota(2056), quota(1030)], count: 3, exit: 2, reason: "rate_limit" },
      { responses: [rate, null], count: 2, exit: 0, reason: "rate_limit" },
      { responses: [{ status: 504 }, null], count: 1, exit: 2, reason: null },
      { responses: [quota(1027), null], count: 1, exit: 2, reason: null },
      { responses: [{ ...rate, headers: { "Retry-After": "900" } }, null], count: 2, exit: 0, reason: "rate_limit", retryAfter: 900 },
    ];
    for (const { responses, count, exit, reason, retryAfter } of cases) {
      const run = setup({ poolResponses: responses });
      const child = spawnSync(process.execPath, run.args, { env: run.env, encoding: "utf8", timeout: 45000 });
      assert.equal(child.status, exit, child.stdout + child.stderr);
      const receipt = json(path.join(run.out, "mmx-stdout.json"));
      const posts = fs.readFileSync(path.join(run.bin, "mmx-pool-posts.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
      assert.deepEqual(posts.map(post => post.key), [1, 2, 3].slice(0, count));
      assert.equal(new Set(posts.map(post => post.body)).size, 1);
      assert.equal(fs.readFileSync(path.join(run.bin, "mmx-keychain-reads"), "utf8"), "offline fixture\n");
      if (retryAfter) assert.equal(receipt.key_failover.attempts[0].retry_after_seconds, retryAfter);
      assert.ok(posts.every(post => post.redirect === "error"));
      assert.equal(receipt.native_request_budget.attempts, count);
      assert.equal(receipt.key_failover.attempts[0].rejection, reason);
      assert.doesNotMatch(JSON.stringify(receipt), /sk-cp-[A-Z]/);
      assert.equal(attempts(run.bin, "zcode").length, 1);
      assert.equal(json(path.join(run.out, "result.json")).providers.mmx.eligible, exit === 0);
      const verified = verify(run);
      assert.equal(verified.status, 0, verified.stdout + verified.stderr);
      if (exit === 0) {
        const archive = json(path.join(run.out, "request.json"));
        const packet = buildRunPacket(fs.readFileSync(path.join(run.out, "packet.json")));
        const replayInputs = {
          execution: json(path.join(run.out, "mmx-execution.json")),
          observed: json(path.join(run.out, "mmx-observed-input.json")),
          expected: { ...packet, promptBytes: Buffer.from(packet.prompt), backend: "real",
            argv: archive.argv.mmx, nativeEntry: archive.native_entries.mmx },
        };
        receipt.key_failover.attempts[0].http_status = 504;
        assert.equal(evaluateSide("mmx", { ...replayInputs, stdoutBytes: Buffer.from(JSON.stringify(receipt)) }).eligible, false);
      }
    }
  });

  test("429 followed by a stream error or a 429 body disconnect stops key rotation and archive retries",
    { skip: process.platform !== "darwin" }, () => {
    const rate = { status: 429 };
    const error = { type: "error", error: { code: 2056, message: "private-upstream" } };
    const stream = { headers: { "content-type": "text/event-stream" }, sse: "data: " + JSON.stringify(error) + "\n\n" };
    for (const responses of [[rate, stream, null], [{ ...rate, disconnect: true }, null]]) {
      const run = setup({ poolResponses: responses });
      const invoke = args => spawnSync(process.execPath, args, { env: run.env, encoding: "utf8", timeout: 45000 });
      assert.equal(invoke(run.args).status, 2);
      assert.equal(verify(run).status, 0);
      const receipt = json(path.join(run.out, "mmx-stdout.json"));
      assert.equal(receipt.status, "api_error");
      assert.equal(receipt.provider_failure.retryable, false);
      assert.equal(receipt.provider_failure.provider_error_code, null);
      assert.equal(receipt.key_failover.attempts.at(-1).rejection, null);
      assert.doesNotMatch(JSON.stringify(receipt), /private-upstream/);
      if (responses[1] === stream) {
        assert.equal(receipt.stream_error_detail, "upstream_error_event");
        assert.deepEqual(receipt.stream_failure, { phase: "before_message", provider_error_code: 2056 });
      }
      const args = [...run.args];
      args[args.indexOf("--out") + 1] += "-next";
      const retry = invoke([...args, "--retry-from", run.out, "--retry-reason", "test interruption"]);
      assert.match(retry.stderr, /outcome is unknown/);
      assert.equal(attempts(run.bin, "zcode").length, 1);
      const posts = fs.readFileSync(path.join(run.bin, "mmx-pool-posts.jsonl"), "utf8").trim().split("\n");
      assert.equal(posts.length, responses.length - 1);
    }
  });

  test("a successful native reply cannot vote without matching attempt, entry and output-limit proofs", () => {
    const { run } = runCase({}, 0, "PASS", "COMPLETED");
    const request = json(path.join(run.out, "request.json"));
    const packet = buildRunPacket(fs.readFileSync(path.join(run.out, "packet.json")));
    for (const side of ["zcode", "mmx"]) {
      const details = {
        execution: json(path.join(run.out, side + "-execution.json")),
        observed: json(path.join(run.out, side + "-observed-input.json")),
        expected: { ...packet, promptBytes: Buffer.from(packet.prompt), backend: "real", argv: request.argv[side], nativeEntry: request.native_entries[side] },
      };
      const receipt = json(path.join(run.out, side + "-stdout.json"));
      const changes = [{ attempts: 2 }, { verified: false }, { blocked: true }, { entry_sha256: "0".repeat(64) },
        { output_limit_verified: false }, { max_output_tokens: request.max_tokens + 1 }];
      if (side === "zcode") changes.push({ model_request_events: 2 });
      for (const change of changes) {
        const altered = { ...receipt, native_request_budget: { ...receipt.native_request_budget, ...change } };
        const outcome = evaluateSide(side, { ...details, stdoutBytes: Buffer.from(JSON.stringify(altered)) });
        assert.equal(outcome.eligible, false);
        assert.equal(outcome.reason, "receipt:native_request_budget");
      }
    }
  });

  test("verify recomputes delivery even when edited records agree on their file digests", () => {
    const { run } = runCase({}, 0, "PASS", "COMPLETED");
    const manifestPath = path.join(run.out, "record-manifest.json");
    const manifest = json(manifestPath);
    function updateRecord(name, record) {
      const bytes = JSON.stringify(record, null, 2) + "\n";
      fs.writeFileSync(path.join(run.out, name), bytes);
      const digest = createHash("sha256").update(bytes).digest("hex");
      manifest.files[name] = digest;
      return digest;
    }
    const observation = json(path.join(run.out, "mmx-observed-input.json"));
    observation.delivery.prompt_sha256 = "0".repeat(64);
    const execution = json(path.join(run.out, "mmx-execution.json"));
    execution.observed_input = updateRecord("mmx-observed-input.json", observation);
    updateRecord("mmx-execution.json", execution);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const edited = verify(run);
    assert.equal(edited.status, 2);
    assert.equal(JSON.parse(edited.stdout).replay, "mismatch");
    for (const side of ["zcode", "mmx"]) assert.equal(attempts(run.bin, side).length, 1);
  });

  test("truncated MMX receipt makes a single PASS inconclusive", () => {
    const { result } = runCase({ mmx: "truncate" }, 2, "NOT_EVALUATED", "NOT_EVALUATED");
    assert.equal(result.providers.zcode.gate, "PASS");
    assert.equal(result.providers.mmx.eligible, false);
  });

  test("bound P1 survives the other CLI returning no events", () => {
    const { result } = runCase({ zcode: "empty", mmx: "fail" }, 1, "FAIL", "NOT_EVALUATED");
    assert.equal(result.providers.zcode.eligible, false);
    assert.equal(result.providers.mmx.gate, "FAIL");
  });

  test("one post-request EEXIST preserves both completed receipts without retrying or sealing the archive", () => {
    const run = setup({ zcode: "reserve-stderr", mmx: "wait-for-zcode-stdout" });
    const child = spawnSync(process.execPath, run.args, { env: run.env, encoding: "utf8", timeout: 30000 });
    assert.equal(child.status, 2, child.stdout + child.stderr);
    assert.match(child.stderr, /could not archive wrapper output.*EEXIST/);
    assert.equal(fs.readFileSync(path.join(run.out, "zcode-stderr.log"), "utf8"), "reserved by fixture\n");
    for (const side of ["zcode", "mmx"]) {
      const receipt = json(path.join(run.out, side + "-stdout.json"));
      assert.equal(receipt.status, "ok");
      assert.equal(receipt.complete, true);
      assert.equal(receipt.exit_code, 0);
    }
    assert.equal(fs.existsSync(path.join(run.out, "record-manifest.json")), false);
    assert.equal(fs.existsSync(path.join(run.out, "result.json")), false);
    const verified = verify(run);
    assert.equal(verified.status, 2);
    assert.equal(JSON.parse(verified.stdout).integrity, "corrupt");
    for (const side of ["zcode", "mmx"]) assert.equal(attempts(run.bin, side).length, 1);
  });

  test("SIGTERM after both native calls leaves one attempt per side and a verifiable round", { timeout: 45000 }, async t => {
    const run = await cancelHangingRound(t);
    assert.equal(checkRound(run, 2, "NOT_EVALUATED", "NOT_EVALUATED").cancelled, true);
  });
});
