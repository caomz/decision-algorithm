"use strict";
require("./support/env.js");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { gunzipSync } = require("node:zlib");
const { resolveLaunch, isolatedEnv, setupMacKeychain, resolveMode, DENIED_TOOLS } = require("../scripts/zcode-chat.js");
const { validateReview, strictJson } = require("../scripts/review.js");

const wrapper = path.resolve(__dirname, "../scripts/zcode-chat.js");
const fixture = path.resolve(__dirname, "fixtures/fake-zcode.cjs");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-offline-"));
fs.chmodSync(root, 0o700);
const driver = path.join(root, "driver.cjs");
const treeDeadline = path.join(root, "tree-deadline.cjs");
fs.writeFileSync(treeDeadline, [
  '"use strict";',
  'const fs = require("node:fs"), path = require("node:path");',
  'const out = process.argv[process.argv.indexOf("--output-dir") + 1];',
  'const nativeTimer = global.setTimeout;',
  'global.setTimeout = (callback, ms, ...args) => {',
  '  if (ms !== 400) return nativeTimer(callback, ms, ...args);',
  '  global.setTimeout = nativeTimer;',
  '  const home = JSON.parse(fs.readFileSync(path.join(out, "launch.json"), "utf8")).scratch_home;',
  '  // Startup watchdog only: still stop the child if it never proves ready.',
  '  const watchdog = nativeTimer(callback, 8500, ...args);',
  '  const limit = performance.now() + 8000;',
  '  const wait = setInterval(() => {',
  '    if (performance.now() >= limit) return clearInterval(wait);',
  '    if (!/^\\d+$/.test(fs.existsSync(path.join(home, "child.pid")) ?',
  '      fs.readFileSync(path.join(home, "child.pid"), "utf8") : "")) return;',
  '    clearInterval(wait);',
  '    clearTimeout(watchdog);',
  '    nativeTimer(() => {',
  '      fs.writeFileSync(path.join(out, "tree-deadline-fired"), String(ms), {flag:"wx", mode:0o600});',
  '      callback(...args);',
  '    }, ms);',
  '  }, 10);',
  '  wait.unref();',
  '  return watchdog;',
  '};',
].join("\n"), { mode: 0o600 });
// Integration tests use the real entry function but never access a real keychain.
fs.writeFileSync(driver, `require(${JSON.stringify(require.resolve("./fixtures/install-budget-test.cjs"))});require(${JSON.stringify(wrapper)}).main(process.argv.slice(2), {setupMacKeychain:()=>null}).then(result=>{process.stdout.write(JSON.stringify(result)+'\\n');process.exitCode=['ok','usage','version'].includes(result.status)?0:1;});`);
let counter = 0;

function run(scenario = "ok", options = {}) {
  const directory = path.join(root, (options.directoryPrefix ?? "") + String(counter++));
  fs.mkdirSync(directory, { mode: 0o700 });
  const output = path.join(directory, "run");
  const cli = path.join(directory, "fake cli.cjs");
  fs.writeFileSync(cli, `require(${JSON.stringify(fixture)}).run(${JSON.stringify(scenario)}, ${JSON.stringify(output)});`);
  const prompt = path.join(directory, "prompt.txt");
  fs.writeFileSync(prompt, options.bytes ?? options.prompt ?? "中文🌟 `literal` $(do-not-run) /logout\n--model remains data");
  const preloads = scenario === "tree" ? ["--require", treeDeadline] : [];
  const args = [...preloads, driver, "--prompt-file", prompt, "--cli-path", cli, "--output-dir", output];
  if (options.review) {
    const ids = path.join(directory, "ids.json");
    fs.writeFileSync(ids, JSON.stringify(["E1"]));
    args.push("--mode", options.review, "--evidence-ids-file", ids);
  }
  if (options.timeout) args.push("--timeout-seconds", String(options.timeout));
  if (options.args) args.push(...options.args);
  const limited = scenario === "efbig" || scenario === "efbig_hang";
  if (limited) args.unshift("-c", 'ulimit -f 1024; exec "$@"', "bash", process.execPath);
  const env = { ...process.env, ZCODE_MODEL: "must-not-reach-child", FAKE_UNTRUSTED: "must-not-reach-child", ...options.env };
  if (options.cancelOnOpen) env.ZCODE_CANCEL_REQUEST_FILE = path.join(output, "stdout.ndjson.gz");
  const result = spawnSync(limited ? "/bin/bash" : process.execPath, args, {
    env,
    encoding: "utf8", timeout: 15000, maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(result.stderr, "");
  const receipt = JSON.parse(result.stdout);
  return { result, receipt, output };
}


function scratchHome(output) {
  return JSON.parse(fs.readFileSync(path.join(output, "launch.json"), "utf8")).scratch_home;
}

function mac08Hash(data) { return createHash("sha256").update(data).digest("hex"); }

function mac08CheckAttachment(output, original, marker) {
  const metadata = JSON.parse(fs.readFileSync(path.join(output, "launch.json"), "utf8"));
  const observed = JSON.parse(fs.readFileSync(path.join(metadata.scratch_home, "attachment-observed.json"), "utf8"));
  const rendered = fs.readFileSync(path.join(output, "prompt.txt"));
  assert.equal(observed.attached, true, "complete rendered prompt must travel through --attach");
  assert.equal(observed.argv_contains_sentinel, false, "material appears in argv");
  assert.equal(observed.env_contains_sentinel, false, "material appears in child env");
  assert.equal(observed.attachment_bytes, rendered.length);
  assert.equal(observed.attachment_sha256, mac08Hash(rendered));
  assert.deepEqual(fs.readFileSync(path.join(metadata.scratch_home, "work/attached-material.txt")), rendered);
  assert.equal(metadata.material_bytes, original.length);
  assert.equal(metadata.material_sha256, mac08Hash(original));
  assert.equal(metadata.rendered_prompt_bytes, rendered.length);
  assert.equal(metadata.rendered_prompt_sha256, mac08Hash(rendered));
  assert.ok(rendered.toString("utf8").includes(marker));
  assert.equal(JSON.stringify(metadata).includes(marker), false, "launch metadata includes private body");
  assert.ok(observed.denied_tools.includes("Read") && observed.denied_tools.includes("Bash"));
  assert.equal(observed.mode, process.platform === "win32" ? "guarded" : "plan");
  assert.ok(observed.argv_prompt_bytes < 256, "argv must contain a fixed short public instruction");
  return rendered.toString("utf8");
}

test("MAC-08 short chat: child argv/env do not contain the rendered prompt", () => {
  const marker = "MAC08_SENTINEL_short_1";
  const original = Buffer.from("中文🌟 /Users/中文 空格\n" + marker + " literal $(do-not-run)", "utf8");
  const { result, receipt, output } = run("ok", { bytes: original, directoryPrefix: "中文 空格 " });
  assert.equal(result.status, 0);
  assert.equal(receipt.status, "ok");
  assert.equal(receipt.text, original.toString("utf8"));
  assert.ok(mac08CheckAttachment(output, original, marker).includes("Answer the question in request."));
});

for (const mode of ["review", "challenge"]) {
  test("MAC-08 " + mode + " preserves complete review schema and evidence IDs in attachment", () => {
    const marker = "MAC08_SENTINEL_" + mode;
    const original = Buffer.from("证据材料中文🌟 " + marker, "utf8");
    const { result, receipt, output } = run("ok", { bytes: original, review: mode });
    assert.equal(result.status, 0);
    assert.equal(receipt.review_gate, "PASS");
    const rendered = mac08CheckAttachment(output, original, marker);
    assert.ok(rendered.includes("REVIEW_SCHEMA\n"));
    assert.ok(rendered.includes("EVIDENCE_IDS\n"));
    assert.ok(rendered.includes('["E1"]'));
    assert.ok(rendered.includes("MATERIAL_JSON\n"));
  });
}

for (const length of [24 * 1024 - 1, 24 * 1024, 24 * 1024 + 1, 128 * 1024]) {
  test("MAC-08 " + length + "-byte input never falls back to inline argv", () => {
    const marker = "MAC08_SENTINEL_size_" + length;
    const original = Buffer.from(marker + "中" + "x".repeat(length - Buffer.byteLength(marker + "中")));
    assert.equal(original.length, length);
    const { result, receipt, output } = run("ok", { bytes: original });
    assert.equal(result.status, 0);
    assert.equal(receipt.text, original.toString("utf8"));
    mac08CheckAttachment(output, original, marker);
  });
}

test("MAC-08 missing attachment fails without falling back to paid argv retry", () => {
  const marker = "MAC08_SENTINEL_missing";
  const { result, receipt, output } = run("attachment_missing", { prompt: marker });
  assert.equal(result.status, 1);
  assert.notEqual(receipt.status, "ok");
  assert.equal(receipt.complete, false);
  assert.equal(receipt.review_gate, "NOT_EVALUATED");
  assert.equal(JSON.stringify(JSON.parse(fs.readFileSync(path.join(output, "launch.json"), "utf8"))).includes(marker), false);
  assert.equal(JSON.stringify(receipt).includes(marker), false);
});

test("UTF-8, literal shell syntax and slash commands remain data; isolation is effective", () => {
  const { result, receipt, output } = run();
  assert.equal(result.status, 0);
  assert.equal(receipt.status, "ok");
  assert.equal(receipt.model, "GLM-test");
  assert.equal(receipt.model_identity_source, "runtime.model_request");
  assert.equal(receipt.stop_reason, "stop");
  assert.equal(receipt.text, "中文🌟 `literal` $(do-not-run) /logout\n--model remains data");
  assert.equal(receipt.complete, true);
  assert.equal(receipt.cleanup_confirmed, true);
  assert.deepEqual(receipt.usage, { inputTokens: 12, outputTokens: 4 });
  for (const name of ["stdout.ndjson.gz", "stderr.log", "receipt.json", "prompt.txt", "launch.json", "progress.json"]) {
    assert.ok(fs.existsSync(path.join(output, name)));
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(output, name)).mode & 0o777, 0o600);
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(output, "progress.json"))).phase, "finished");
});

for (const [scenario, status] of Object.entries({
  missing_model: "schema_mismatch", missing_stop: "schema_mismatch", missing_turn: "schema_mismatch",
  missing_result: "schema_mismatch", duplicate_turn: "schema_mismatch", duplicate_result: "schema_mismatch",
  mismatch: "schema_mismatch", trailing: "schema_mismatch", badjson: "schema_mismatch", invalid_utf8: "schema_mismatch",
  cancelled: "schema_mismatch", tool: "policy_violation", exposed_tools: "policy_violation", permission: "policy_violation",
  nonzero: "cli_error", stderr: "cli_error", auth: "auth_error", quota: "quota_error", version: "unsupported_cli",
  runtime_version_bad: "unsupported_cli", truncated: "incomplete",
})) test(`rejects ${scenario}`, () => {
  const { result, receipt } = run(scenario);
  assert.equal(result.status, 1);
  assert.equal(receipt.status, status);
  assert.equal(receipt.complete, false);
  assert.equal(receipt.review_gate, "NOT_EVALUATED");
  assert.ok(!JSON.stringify(receipt).includes("synthetic-private-value"));
});

test("monotonic phase receipt separates parsed result, process exit, stdio close and cleanup", () => {
  const marker = "F1_PRIVATE_MATERIAL_SENTINEL";
  const { result, receipt, output } = run("result_hold_open", { prompt: marker });
  assert.equal(result.status, 0);
  assert.equal(receipt.status, "ok");
  assert.equal(receipt.cleanup_confirmed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output, "receipt.json"), "utf8")), receipt);
  const phases = receipt.phase_timings_ms;
  const keys = ["version_probe_started", "version_probe_finished", "child_spawn_requested", "first_stdout_data",
    "request_event_parsed", "result_event_parsed", "child_exit", "stdio_close",
    "cleanup_started", "cleanup_finished", "receipt_ready"];
  assert.deepEqual(Object.keys(phases), keys);
  const values = keys.map(key => phases[key]);
  assert.ok(values.every(value => Number.isSafeInteger(value) && value >= 0));
  assert.deepEqual(values, [...values].sort((a, b) => a - b));
  assert.ok(phases.child_exit - phases.result_event_parsed >= 80, JSON.stringify(phases));
  assert.ok(Math.abs((phases.version_probe_finished - phases.version_probe_started) - receipt.version_probe.elapsed_ms) <= 2);
  assert.doesNotMatch(JSON.stringify(phases), /F1_PRIVATE_MATERIAL_SENTINEL|fake-provider|GLM-test/);
});

test("phase receipt preserves unobserved phases and does not authenticate a parsed result", () => {
  const versionFailure = run("version").receipt;
  assert.equal(versionFailure.status, "unsupported_cli");
  assert.ok(Number.isInteger(versionFailure.phase_timings_ms.version_probe_finished));
  for (const key of ["child_spawn_requested", "first_stdout_data", "request_event_parsed",
    "result_event_parsed", "child_exit", "stdio_close", "cleanup_started", "cleanup_finished"]) {
    assert.equal(versionFailure.phase_timings_ms[key], null);
  }
  assert.equal(run("missing_result").receipt.phase_timings_ms.result_event_parsed, null);
  const nonzero = run("nonzero").receipt;
  assert.equal(nonzero.status, "cli_error");
  assert.equal(nonzero.complete, false);
  assert.ok(Number.isInteger(nonzero.phase_timings_ms.result_event_parsed));
  const trailing = run("result_no_newline").receipt;
  assert.equal(trailing.status, "ok");
  assert.ok(trailing.phase_timings_ms.result_event_parsed >= trailing.phase_timings_ms.stdio_close);
});

test("split UTF-8 and large replies are retained without silent truncation", () => {
  assert.equal(run("split_utf8").receipt.status, "ok");
  const receipt = run("large").receipt;
  assert.equal(receipt.text, "中文🌟".repeat(80000));
  assert.equal(receipt.truncated, false);
});
test("missing usage stays null", () => assert.equal(run("missing_usage").receipt.usage, null));
test("the two-line runtime version is accepted on the second line", () => {
  const { receipt } = run("runtime_version_ok");
  assert.equal(receipt.status, "ok");
  assert.equal(receipt.cli_version, "0.17.1");
});
test("a runtime version other than the supported one is rejected", () => {
  const { receipt } = run("runtime_version_bad");
  assert.equal(receipt.status, "unsupported_cli");
  assert.equal(receipt.cli_invoked, false);
});
test("version probe distinguishes slow startup, command errors, malformed and unsupported versions", () => {
  const { probeVersion, VERSION_TIMEOUT_MS } = require("../scripts/zcode-chat.js");
  assert.equal(VERSION_TIMEOUT_MS, 45000);
  function check(result) {
    const probe = probeVersion({ command: "node", prefix: ["cli"] }, {}, (bin, args, opt) => {
      assert.deepEqual(args, ["cli", "--version"]);
      assert.equal(opt.timeout, 45000);
      assert.equal(opt.killSignal, "SIGKILL");
      return { status: 0, stdout: "0.17.1\n", stderr: "private-message", ...result };
    });
    assert.ok(!JSON.stringify(probe).includes("private-message"));
    assert.ok(probe.elapsed_ms >= 0);
    return probe;
  }
  assert.equal(check({ status: null, signal: "SIGKILL", error: { code: "ETIMEDOUT" } }).reason, "cli_version_timeout");
  assert.equal(check({ status: 1 }).reason, "cli_version_failed");
  assert.equal(check({ stdout: "private-message" }).reason, "cli_version_unreadable");
  assert.equal(check({ stdout: "zcode-runtime 0.17.1\n" }).ok, true);
  assert.equal(check({ stdout: "zcode-runtime 0.17.2" }).reason, "unsupported_cli");
  assert.equal(check({ stdout: "zcode 0.17.1" }).ok, true);
  assert.equal(check({ stdout: "zcode 0.17.2" }).reason, "unsupported_cli");
  assert.equal(check({ stdout: "zcode-app-cli 3.18.1-46\r\nzcode-runtime 0.17.1\r\n" }).ok, true);
  assert.equal(check({ stdout: "zcode-runtime 0.17.1\nzcode-runtime 0.17.2" }).ok, false);
});
test("the permission mode is platform-specific, overridable and recorded", () => {
  assert.equal(resolveMode({}, "win32"), "guarded");
  assert.equal(resolveMode({}, "darwin"), "plan");
  assert.equal(resolveMode({}, "linux"), "plan");
  assert.equal(resolveMode({ ZCODE_CLI_MODE: "plan" }, "win32"), "plan");
  assert.equal(resolveMode({ ZCODE_CLI_MODE: "guarded" }, "darwin"), "guarded");
  assert.throws(() => resolveMode({ ZCODE_CLI_MODE: "yolo" }, "win32"), { status: "usage_error" });
  assert.throws(() => resolveMode({ ZCODE_CLI_MODE: "build" }, "darwin"), { status: "usage_error" });
});
test("native network status frames sharing model IDs are not misclassified as ModelRequest", () => {
  const { receipt } = run("network_events");
  assert.equal(receipt.status, "ok");
  assert.equal(receipt.model, "GLM-test");
  assert.equal(receipt.tool_requests, 0);
});
test("a same-turn native 429 with terminal code 1302 keeps only structured quota details", () => {
  for (const scenario of ["provider_quota", "provider_quota_unterminated"]) {
    const { result, receipt } = run(scenario);
    assert.equal(result.status, 1);
    assert.equal(receipt.status, "quota_error");
    assert.equal(receipt.review_gate, "NOT_EVALUATED");
    assert.equal(receipt.timeout_seconds, 1200);
    assert.deepEqual(receipt.provider_failure, {
      http_status: 429, provider_error_code: 1302, rate_limited: true, retryable: false,
      retry_after_present: true, retry_after_seconds: 60, terminal_error_code: 1302,
    });
    assert.doesNotMatch(JSON.stringify(receipt), /synthetic-private/);
  }
});
test("a provider code alone or a different turn cannot turn a CLI failure into quota", () => {
  for (const scenario of ["provider_quota_other_turn", "provider_code_alone"]) {
    const { receipt } = run(scenario);
    assert.equal(receipt.status, "cli_error");
    assert.equal(receipt.provider_failure, undefined);
  }
});
test("invalid input is rejected before CLI invocation", () => {
  for (const bytes of [Buffer.from([0xff]), Buffer.from("a\0b"), Buffer.alloc(0)]) {
    const { receipt } = run("ok", { bytes });
    assert.notEqual(receipt.status, "ok");
    assert.equal(receipt.cli_invoked, false);
  }
});
test("UTF-8 BOM is decoded without changing the question", () => {
  assert.equal(run("ok", { bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("中文")]) }).receipt.text, "中文");
});
test("existing output directories remain untouched", () => {
  const directory = path.join(root, "existing-output");
  fs.mkdirSync(directory);
  const prompt = path.join(root, "existing-prompt.txt");
  fs.writeFileSync(prompt, "question");
  const cli = path.join(root, "existing-fake.cjs");
  fs.writeFileSync(cli, `require(${JSON.stringify(fixture)}).run("ok");`);
  const result = spawnSync(process.execPath, [wrapper, "--prompt-file", prompt, "--cli-path", cli, "--output-dir", directory], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).cli_invoked, false);
  assert.deepEqual(fs.readdirSync(directory), []);
});
test("installed manifest mismatch blocks model invocation", () => {
  const directory = path.join(root, "install-fixture");
  const names = ["SKILL.md", "scripts/zcode-chat.js", "scripts/zcode-run.js", "scripts/zcode-batch.js", "scripts/request-budget.js", "scripts/request-budget-preload.cjs", "scripts/review.js", "references/review-v1.schema.json"];
  const files = {};
  for (const name of names) {
    const target = path.join(directory, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const data = fs.readFileSync(path.resolve(__dirname, "..", name));
    fs.writeFileSync(target, data);
    // The manifest hashes LF-normalized content, so the same manifest verifies
    // a CRLF checkout and an LF checkout of the same file.
    files[name] = createHash("sha256").update(data.toString("utf8").replace(/\r\n/g, "\n"), "utf8").digest("hex");
  }
  fs.writeFileSync(path.join(directory, ".zcode-release.json"), JSON.stringify({ format: 1, files }));
  const baseline = spawnSync(process.execPath, ["-e", `require(${JSON.stringify(path.join(directory, "scripts/zcode-chat.js"))}).checkInstall();`], { encoding: "utf8" });
  assert.equal(baseline.status, 0, baseline.stderr);
  fs.appendFileSync(path.join(directory, "SKILL.md"), "\nchanged\n");
  const result = spawnSync(process.execPath, [path.join(directory, "scripts/zcode-chat.js"), "--prompt-file", "unused.txt"], { encoding: "utf8" });
  const receipt = JSON.parse(result.stdout);
  assert.equal(result.status, 1);
  assert.equal(receipt.status, "install_mismatch");
  assert.equal(receipt.cli_invoked, false);
});
test("one manifest verifies both a CRLF and an LF copy of the same file", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "..", "SKILL.md"));
  const lf = source.toString("utf8").replace(/\r\n/g, "\n");
  const crlf = lf.replace(/\n/g, "\r\n");
  assert.notEqual(lf, crlf, "the fixture must exercise a real line-ending difference");
  const directory = path.join(root, "eol-fixture");
  fs.mkdirSync(path.join(directory, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(directory, "references"), { recursive: true });
  const budgetFiles = {};
  for (const name of ["scripts/request-budget.js", "scripts/request-budget-preload.cjs"]) {
    const bytes = fs.readFileSync(path.resolve(__dirname, "..", name));
    fs.writeFileSync(path.join(directory, name), bytes);
    budgetFiles[name] = createHash("sha256").update(bytes.toString("utf8").replace(/\r\n/g, "\n")).digest("hex");
  }
  // Copy the real wrapper so checkInstall runs its actual verification path.
  const wrapperSource = fs.readFileSync(path.resolve(__dirname, "..", "scripts/zcode-chat.js"));
  const reviewSource = fs.readFileSync(path.resolve(__dirname, "..", "scripts/review.js"));
  const schemaSource = fs.readFileSync(path.resolve(__dirname, "..", "references/review-v1.schema.json"));
  fs.writeFileSync(path.join(directory, "scripts/zcode-chat.js"), wrapperSource);
  fs.writeFileSync(path.join(directory, "scripts/review.js"), reviewSource);
  fs.writeFileSync(path.join(directory, "scripts/zcode-run.js"), "module.exports = {};\n");
  fs.writeFileSync(path.join(directory, "scripts/zcode-batch.js"), "module.exports = {};\n");
  fs.writeFileSync(path.join(directory, "references/review-v1.schema.json"), schemaSource);
  const digest = data => createHash("sha256").update(data.toString("utf8").replace(/\r\n/g, "\n"), "utf8").digest("hex");
  fs.writeFileSync(path.join(directory, ".zcode-release.json"), JSON.stringify({
    format: 1,
    files: {
      "SKILL.md": digest(Buffer.from(lf, "utf8")),
      "scripts/zcode-chat.js": digest(wrapperSource),
      "scripts/zcode-run.js": digest(Buffer.from("module.exports = {};\n", "utf8")),
      "scripts/zcode-batch.js": digest(Buffer.from("module.exports = {};\n", "utf8")),
      "scripts/review.js": digest(reviewSource),
      ...budgetFiles,
      "references/review-v1.schema.json": digest(schemaSource),
    },
  }));
  const check = () => spawnSync(process.execPath, ["-e", `require(${JSON.stringify(path.join(directory, "scripts/zcode-chat.js"))}).checkInstall();`], { encoding: "utf8" });
  fs.writeFileSync(path.join(directory, "SKILL.md"), Buffer.from(crlf, "utf8"));
  assert.equal(check().status, 0, "a CRLF checkout must pass the manifest");
  fs.writeFileSync(path.join(directory, "SKILL.md"), Buffer.from(lf, "utf8"));
  assert.equal(check().status, 0, "an LF checkout must pass the same manifest");
});
for (const [scenario, status, title] of [
  ["efbig", "io_error", "EFBIG while recording incompressible stdout"],
  ["over_limit", "output_limit", "stdout over 64 MiB"],
  ["stream_sigterm", "cancelled", "SIGTERM while streaming stdout"],
]) test(title, { timeout: 20000, skip: process.platform === "win32" && scenario !== "over_limit" }, () => {
  const { result, receipt } = run(scenario, { timeout: 10 });
  assert.equal(result.status, 1);
  assert.equal(receipt.status, status);
  assert.equal(receipt.complete, false);
  assert.equal(receipt.cleanup_confirmed, true);
});
test("timeout terminates the child process group", () => {
  const { receipt } = run("hang", { timeout: 0.2 });
  assert.equal(receipt.status, "timeout");
  assert.equal(receipt.complete, false);
  assert.equal(receipt.cleanup_confirmed, true);
});

function checkRaw({ receipt, output }) {
  const file = "stdout.ndjson.gz";
  const compressed = fs.readFileSync(path.join(output, file));
  const data = gunzipSync(compressed);
  assert.deepEqual(receipt.raw_stdout, { file, bytes: data.length, sha256: mac08Hash(data),
    compressed_bytes: compressed.length, complete: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output, "receipt.json"))).raw_stdout, receipt.raw_stdout);
  return data;
}

for (const [scenario, status] of [
  ["shard", "ok"], ["stream_timeout", "timeout"], ["stream_sigterm", "cancelled"], ["mixed_limit", "output_limit"],
]) test("raw stdout strictly matches the receipt after " + status,
  { timeout: 20000, skip: process.platform === "win32" && scenario === "stream_sigterm" }, t => {
    const outcome = run(scenario, { timeout: scenario === "stream_timeout" ? 1 : 10 });
    assert.equal(outcome.receipt.status, status);
    const data = checkRaw(outcome);
    assert.ok(data.length > 0);
    if (status === "ok") {
      assert.ok(data.equals(fs.readFileSync(path.join(scratchHome(outcome.output), "expected.bin"))));
      const { bytes, compressed_bytes } = outcome.receipt.raw_stdout;
      t.diagnostic(`synthetic NDJSON shard: ${bytes} bytes -> ${compressed_bytes} bytes`);
      assert.ok(bytes >= 11e6 && bytes <= 14e6);
      assert.ok(compressed_bytes <= 1.5e6);
    }
    if (status === "output_limit") {
      const log = fs.readFileSync(path.join(outcome.output, "stderr.log"));
      assert.equal(log.toString(), "before");
      assert.equal(data.includes("late"), false);
      assert.ok(data.length >= 63 * 1024 * 1024 && data.length + log.length <= 64 * 1024 * 1024);
    }
  });

test("cancellation after opening stdout but before spawn closes a valid empty gzip", { timeout: 20000 }, () => {
  const outcome = run("ok", { cancelOnOpen: true });
  assert.equal(outcome.receipt.status, "cancelled");
  assert.equal(outcome.receipt.cli_invoked, false);
  assert.equal(checkRaw(outcome).length, 0);
});

test("EFBIG leaves an incomplete raw stream receipt", { timeout: 20000, skip: process.platform === "win32" }, () => {
  const { receipt, output } = run("efbig", { timeout: 10 });
  assert.equal(receipt.raw_stdout.complete, false);
  assert.equal(receipt.raw_stdout.compressed_bytes, fs.statSync(path.join(output, "stdout.ndjson.gz")).size);
});

test("EFBIG stops a live CLI well before the request deadline", { timeout: 20000, skip: process.platform === "win32" }, () => {
  const timeout = 10;
  const started = performance.now();
  const { receipt, result } = run("efbig_hang", { timeout });
  const elapsed = performance.now() - started;
  assert.equal(receipt.status, "io_error");
  assert.equal(receipt.cleanup_confirmed, true);
  assert.equal(receipt.raw_stdout.complete, false);
  assert.equal(result.status, 1);
  assert.ok(elapsed < timeout * 1000 / 2, `CLI stopped after ${elapsed} ms`);
});

test("a successful CLI with a substituted valid gzip fails readback", { timeout: 20000 }, () => {
  const { receipt, result, output } = run("replace_raw", { timeout: 10 });
  assert.equal(receipt.exit_code, 0);
  assert.equal(receipt.status, "io_error");
  assert.equal(receipt.complete, false);
  assert.equal(receipt.raw_stdout.complete, false);
  assert.equal(result.status, 1);
  const file = path.join(output, "stdout.ndjson.gz");
  const original = gunzipSync(fs.readFileSync(file + ".original"));
  const replacement = gunzipSync(fs.readFileSync(file));
  assert.equal(original.length, replacement.length);
  assert.equal(mac08Hash(original), receipt.raw_stdout.sha256);
  assert.notEqual(mac08Hash(replacement), receipt.raw_stdout.sha256);
});

test("timeout also kills a descendant ignoring SIGTERM", { skip: process.platform === "win32" }, () => {
  const { receipt, output } = run("tree", { timeout: 0.4 });
  assert.equal(receipt.status, "timeout");
  assert.equal(receipt.complete, false);
  assert.equal(receipt.cleanup_confirmed, true);
  const pid = Number(fs.readFileSync(path.join(scratchHome(output), "child.pid"), "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 0, "grandchild readiness published a valid pid");
  assert.equal(fs.readFileSync(path.join(output, "tree-deadline-fired"), "utf8"), "400");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
for (const mode of ["review", "challenge"]) test(`${mode} validates review-v1 with evidence IDs`, () => {
  const receipt = run("ok", { review: mode }).receipt;
  assert.equal(receipt.status, "ok");
  assert.equal(receipt.review_gate, "PASS");
  assert.deepEqual(receipt.review.findings, []);
  const invalid = run("review_bad", { review: mode }).receipt;
  assert.equal(invalid.status, "review_schema_mismatch");
  assert.equal(invalid.review_gate, "NOT_EVALUATED");
  assert.equal(invalid.text, "not a review");
  assert.ok(typeof invalid.review_error === "string" && invalid.review_error.length > 0 && invalid.review_error.length <= 300);
});
test("default request timeout matches the MMX-paired 1200 seconds", () => {
  const { parseArgs } = require("../scripts/zcode-chat.js");
  assert.equal(parseArgs(["--prompt-file", "x"]).timeout, 1200);
  assert.equal(parseArgs(["--prompt-file", "x", "--timeout-seconds", "60"]).timeout, 60);
});

function finding(kind, severity, evidence_refs = ["E1"]) {
  return { kind, severity, evidence_refs, title: "Finding", condition: "Condition", impact: "Impact", recommendation: "Fix" };
}
function review(findings) { return JSON.stringify({ version: 1, summary: "Summary", findings }); }
test("review semantic gates match the shared protocol", () => {
  assert.equal(validateReview(review([finding("confirmed_defect", "P1")]), ["E1"]).review_gate, "FAIL");
  assert.equal(validateReview(review([finding("evidence_gap", "P1")]), ["E1"]).review_gate, "NOT_EVALUATED");
  assert.equal(validateReview(review([finding("advisory", "P2")]), ["E1"]).review_gate, "PASS");
  for (const invalid of [finding("advisory", "P1"), finding("confirmed_defect", "P1", []), finding("confirmed_defect", "P2", ["UNKNOWN"])]) {
    assert.throws(() => validateReview(review([invalid]), ["E1"]));
  }
  assert.throws(() => validateReview('{"version":1,"version":1,"summary":"x","findings":[]}', ["E1"]));
  // Regression: the 2026-11-15 cross-review rounds failed with the opaque "review field
  // type/value" because the model returned "version":"1" (string). The error must name the field.
  assert.throws(() => validateReview(review([]).replace('"version":1', '"version":"1"'), ["E1"]), /version.*expected integer/);
  assert.throws(() => strictJson('{"a":1,"\\u0061":2}'));
});
test("launcher resolution preserves isolation and refuses arbitrary shell wrappers", () => {
  const cli = path.join(root, "launcher");
  const bundle = path.join(root, "Workspace/app/zcode.cjs");
  fs.mkdirSync(path.dirname(bundle), { recursive: true });
  fs.writeFileSync(bundle, "");
  fs.writeFileSync(cli, '#!/bin/sh\nexec mise exec node@24.14.0 -- node "$HOME/Workspace/app/zcode.cjs" "$@"\n');
  assert.equal(resolveLaunch(cli, root).entry, fs.realpathSync(bundle));
  fs.writeFileSync(cli, "#!/bin/sh\necho dangerous\n");
  assert.throws(() => resolveLaunch(cli, root), { status: "unsupported_launcher" });
  // A batch file that is not the documented npm shim stays unsupported; the
  // batch text is never handed to a shell.
  assert.throws(() => resolveLaunch("example.cmd"), { status: "unsupported_launcher" });
});
test("npm shims resolve to their JavaScript entry instead of running a shell", () => {
  const directory = path.join(root, "npm-global");
  const script = path.join(directory, "node_modules/zcode-app-cli/bin/zcode.js");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, "");
  const windows = path.join(directory, "zcode.cmd");
  fs.writeFileSync(windows, '@ECHO off\r\nSETLOCAL\r\n"%_prog%" "%dp0%\\node_modules\\zcode-app-cli\\bin\\zcode.js" %*\r\n');
  const resolved = resolveLaunch(windows);
  assert.equal(resolved.command, process.execPath);
  assert.equal(resolved.entry, fs.realpathSync(script));
  assert.deepEqual(resolved.prefix, [resolved.entry]);
  const posix = path.join(directory, "zcode");
  fs.writeFileSync(posix, '#!/bin/sh\nbasedir=$(dirname "$0")\nexec node "$basedir/node_modules/zcode-app-cli/bin/zcode.js" "$@"\n');
  assert.equal(resolveLaunch(posix).entry, fs.realpathSync(script));
});
test("environment shares only auth roots and explicit supported transport settings", () => {
  const env = isolatedEnv("/scratch/home", { PATH: "/bin", NODE_OPTIONS: "bad", ZCODE_STORAGE_DIR: "/original", ZCODE_HTTP_PROXY: "http://proxy.example", ZCODE_DATA_BASE_DIR: "/auth" });
  assert.equal(env.HOME, "/scratch/home");
  assert.equal(env.ZCODE_DATA_BASE_DIR, "/auth");
  assert.equal(env.ZCODE_HTTP_PROXY, "http://proxy.example");
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.notEqual(env.ZCODE_STORAGE_DIR, "/original");
  assert.ok(DENIED_TOOLS.includes("escalate"));
});
test("the auth bridge stays inert off macOS and reports a lookup failure", () => {
  const home = path.join(root, "mac-home-inert");
  assert.equal(setupMacKeychain(home, "linux", () => { throw new Error("must not run"); }), null);
  assert.equal(setupMacKeychain(home, "win32", () => { throw new Error("must not run"); }), null);
  assert.throws(() => setupMacKeychain(home, "darwin", () => ({ status: 1 })), { status: "auth_environment_error" });
});
// The macOS branch links a file, which needs POSIX symlink semantics. On
// Windows the same call needs elevated rights, so the link itself is asserted
// where it can be created.
test("macOS auth bridge links the existing default keychain without copying or changing it", { skip: process.platform === "win32" }, () => {
  const home = path.join(root, "mac-home");
  const store = path.join(root, "synthetic.keychain-db");
  fs.writeFileSync(store, "synthetic-store");
  const fakeSecurity = (command, args, options) => {
    assert.equal(command, "/usr/bin/security");
    assert.deepEqual(args, ["default-keychain", "-d", "user"]);
    assert.equal(options.shell, false);
    return { status: 0, stdout: JSON.stringify(store) + "\n" };
  };
  assert.equal(setupMacKeychain(home, "darwin", fakeSecurity), "existing-default-keychain-link");
  const link = path.join(home, "Library/Keychains/login.keychain-db");
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.realpathSync(link), fs.realpathSync(store));
  assert.equal(fs.readFileSync(store, "utf8"), "synthetic-store");
});
test("empty invocation and version do not invoke a CLI", () => {
  for (const args of [[], ["--version"]]) {
    const result = spawnSync(process.execPath, [wrapper, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.ok(["usage", "version"].includes(JSON.parse(result.stdout).status));
  }
});

const supervisor = require("../scripts/zcode-run.js");
async function runSupervised(scenario, timeout = 2) {
  const directory = path.join(root, `supervised-${counter++}`);
  fs.mkdirSync(directory);
  const cli = path.join(directory, "fake.cjs");
  const prompt = path.join(directory, "prompt.txt");
  fs.writeFileSync(cli, `require(${JSON.stringify(fixture)}).run(${JSON.stringify(scenario)});`);
  fs.writeFileSync(prompt, "supervised question");
  const job = path.join(directory, "job");
  const launch = supervisor.start(job, ["--prompt-file", prompt, "--cli-path", cli, "--timeout-seconds", String(timeout)], { wrapperPath: driver });
  assert.ok(Number.isSafeInteger(launch.supervisor_pid));
  const deadline = Date.now() + 10000;
  let result;
  do {
    await new Promise(resolve => setTimeout(resolve, 30));
    result = supervisor.status(job);
  } while (["running", "unknown"].includes(result.status) &&
    !(scenario === "kill_wrapper" && fs.existsSync(path.join(job, "execution.json"))) &&
    Date.now() < deadline);
  return { result, job };
}
test("durable supervisor keeps a real exit receipt and complete wrapper reply", async () => {
  const { result } = await runSupervised("network_events");
  assert.equal(result.status, "finished");
  assert.equal(result.execution.exit_code, 0);
  assert.equal(result.execution.signal, null);
  assert.equal(result.receipt.status, "ok");
  assert.equal(result.receipt.text, "supervised question");
});
test("supervisor preserves nonzero timeout and child cleanup evidence", async () => {
  const { result } = await runSupervised("hang", 0.2);
  assert.equal(result.status, "finished");
  assert.equal(result.execution.exit_code, 1);
  assert.equal(result.receipt.status, "timeout");
  assert.equal(result.receipt.cleanup_confirmed, true);
});
test("abrupt wrapper death is UNKNOWN, preserving independent signal evidence without a false finish", { skip: process.platform === "win32" }, async () => {
  const { result, job } = await runSupervised("kill_wrapper");
  assert.equal(result.status, "unknown");
  assert.equal(result.integrity, "incomplete");
  const execution = JSON.parse(fs.readFileSync(path.join(job, "execution.json"), "utf8"));
  assert.equal(execution.signal, "SIGKILL");
  assert.equal(execution.receipt_exists, false);
  assert.equal(result.receipt, undefined);
  assert.equal(supervisor.verify(job).integrity, "incomplete");
  const progress = JSON.parse(fs.readFileSync(path.join(job, "run/progress.json")));
  assert.equal(progress.phase, "running");
  assert.ok(progress.wrapper_pid > 0);
  assert.ok(progress.cli_pid > 0);
});
test("supervisor refuses caller output overrides and existing job directories", () => {
  assert.throws(() => supervisor.start(path.join(root, "unused"), ["--prompt-file", "unused", "--output-dir", "other"]));
  assert.throws(() => supervisor.start(root, ["--prompt-file", "unused"]));
});
test("truncated receipt never hides the independently recorded exit status", () => {
  const job = path.join(root, "truncated-receipt-job");
  fs.mkdirSync(path.join(job, "run"), { recursive: true });
  fs.writeFileSync(path.join(job, "launch.json"), JSON.stringify({ supervisor_pid: 99999999 }));
  fs.writeFileSync(path.join(job, "execution.json"), JSON.stringify({ exit_code: null, signal: "SIGKILL", receipt_exists: true }));
  fs.writeFileSync(path.join(job, "run/receipt.json"), '{"status":');
  const result = supervisor.status(job);
  assert.equal(result.status, "finished");
  assert.equal(result.execution.signal, "SIGKILL");
  assert.equal(result.receipt_unreadable, true);
  assert.equal(result.receipt, undefined);
});
test("a supervisor that exits during the liveness probe is reported as finished", () => {
  for (const probe of [false, null]) {
    const job = path.join(root, `finishing-job-${counter++}`);
    fs.mkdirSync(job);
    fs.writeFileSync(path.join(job, "launch.json"), JSON.stringify({ supervisor_pid: 99999999 }));
    // The worker saves execution.json and only then exits, so a probe that
    // finds the supervisor gone can come right after the job finished.
    const isAlive = () => {
      fs.writeFileSync(path.join(job, "execution.json"), JSON.stringify({ exit_code: 0, signal: null, reason: "child_exit", receipt_exists: false }));
      return probe;
    };
    const result = supervisor.status(job, { isAlive });
    assert.equal(result.status, "finished", `probe=${probe}`);
    assert.equal(result.execution.exit_code, 0);
    assert.equal(result.supervisor_alive, undefined);
  }
});
test("without execution.json the liveness probe decides running, interrupted or unknown", () => {
  const job = path.join(root, "probe-only-job");
  fs.mkdirSync(job);
  fs.writeFileSync(path.join(job, "launch.json"), JSON.stringify({ supervisor_pid: 99999999 }));
  for (const [probe, state] of [[true, "running"], [false, "interrupted"], [null, "unknown"]]) {
    const result = supervisor.status(job, { isAlive: () => probe });
    assert.equal(result.status, state);
    assert.equal(result.supervisor_alive, probe);
  }
  // The default probe sees that pid 99999999 does not exist.
  assert.equal(supervisor.status(job).status, "interrupted");
});
test("SKILL.md, the release manifest and the wrapper agree on one version", () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../.zcode-release.json"), "utf8"));
  const frontmatter = fs.readFileSync(path.resolve(__dirname, "../SKILL.md"), "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(frontmatter, "SKILL.md needs a frontmatter block");
  const declared = frontmatter[1].match(/^version:\s*(\S+)\s*$/m);
  assert.ok(declared, "SKILL.md frontmatter needs a version");
  const reported = JSON.parse(spawnSync(process.execPath, [wrapper, "--version"], { encoding: "utf8" }).stdout);
  assert.equal(declared[1], manifest.version);
  assert.equal(reported.version, manifest.version);
});

// Pinned model: the caller names provider, model and level for one request,
// and the user's own default stays as it is.
const pinArgs = ["--provider", "bigmodel-api", "--model", "GLM-5.4", "--reasoning-level", "max"];
function pinnedRun(scenario, { schemaVersion = 1, env = {}, args = pinArgs } = {}) {
  const secret = "synthetic-secret-" + counter, file = path.join(root, "provider-config-" + counter + ".json");
  fs.writeFileSync(file, JSON.stringify({ schemaVersion, config: {
    providerConfigRules: { providerRules: [{ providerId: "bigmodel-api", config: { access: { type: "api-key", apiKey: secret } } }] },
    modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    defaultModelSelection: { providerId: "bigmodel-api", modelId: "GLM-5.3-Flash", options: { reasoningLevel: "low" } },
  } }), { mode: 0o600 });
  const before = fs.readFileSync(file);
  const outcome = run(scenario, { args, env: { ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: file, ...env } });
  assert.deepEqual(fs.readFileSync(file), before);
  // Neither the credential nor the path of the file may reach any evidence.
  const scan = target => {
    if (fs.statSync(target).isDirectory()) return fs.readdirSync(target).forEach(name => scan(path.join(target, name)));
    const bytes = fs.readFileSync(target);
    const data = target.endsWith(".gz") ? gunzipSync(bytes) : bytes;
    for (const text of [secret, file]) assert.equal(data.includes(text), false, path.basename(target));
  };
  scan(outcome.output);
  for (const text of [secret, file]) assert.equal(outcome.result.stdout.includes(text), false);
  return outcome;
}

test("a pinned model needs a provider, a model and a reasoning level, all plain names", () => {
  const { parseArgs } = require("../scripts/zcode-chat.js");
  const base = ["--prompt-file", "prompt.txt"];
  assert.deepEqual(parseArgs([...base, ...pinArgs]).pin, { providerId: "bigmodel-api", modelId: "GLM-5.4", reasoningLevel: "max" });
  assert.equal(parseArgs([...base, "--provider", "account:bigmodel-start-plan", ...pinArgs.slice(2)]).pin.providerId, "account:bigmodel-start-plan");
  assert.equal(parseArgs(base).pin, undefined);
  for (const bad of [pinArgs.slice(0, 2), pinArgs.slice(2, 4), pinArgs.slice(4), pinArgs.slice(0, 4), pinArgs.slice(2),
    [...pinArgs, "--model", "GLM-5.4"], [...pinArgs.slice(0, 3), "GLM 5.4", ...pinArgs.slice(4)], [...pinArgs.slice(0, 3), "", ...pinArgs.slice(4)],
    ["--provider", "../x", ...pinArgs.slice(2)], [...pinArgs.slice(0, 5), "x".repeat(129)]]) {
    assert.throws(() => parseArgs([...base, ...bad]), { status: "usage_error" }, bad.join(" "));
  }
});

test("a pinned request runs with the named model while the host default stays another one", () => {
  const { result, receipt, output } = pinnedRun("pin_ok");
  assert.equal(result.status, 0, result.stdout);
  const override = { provider_id: "bigmodel-api", model_id: "GLM-5.4", reasoning_level: "max" };
  assert.deepEqual([receipt.provider, receipt.model, receipt.requested_reasoning_level], Object.values(override));
  assert.deepEqual(receipt.model_override, override);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output, "launch.json"), "utf8")).model_override, override);
  assert.deepEqual(receipt.native_request_budget.model_override, { applied: true, wire_model_verified: true, wire_thinking: null, wire_effort: null });
  assert.deepEqual(JSON.parse(JSON.parse(fs.readFileSync(path.join(scratchHome(output), "attachment-observed.json"), "utf8")).pin),
    { providerId: "bigmodel-api", modelId: "GLM-5.4", reasoningLevel: "max" });
});

for (const scenario of ["pin_other_provider", "pin_other_model", "pin_other_level", "pin_no_level"]) {
  test("a pinned request is rejected when the runtime reports something else: " + scenario, () => {
    const { result, receipt } = pinnedRun(scenario);
    assert.equal(result.status, 1);
    assert.equal(receipt.status, "model_override_mismatch");
    assert.equal(receipt.complete, false);
    assert.equal(receipt.review_gate, "NOT_EVALUATED");
  });
}

test("a pinned request stops before dispatch when the provider file cannot take the pin", () => {
  const { result, receipt } = pinnedRun("pin_ok", { schemaVersion: 2 });
  assert.equal(result.status, 1);
  assert.equal(receipt.status, "model_override_not_applied");
  assert.equal(receipt.native_request_budget.attempts, 0);
});

test("an inherited pin is dropped unless this call names a model", () => {
  const stale = JSON.stringify({ providerId: "bigmodel-api", modelId: "GLM-5.4", reasoningLevel: "max" });
  const { result, receipt, output } = run("ok", { env: { ZCODE_WRAPPER_MODEL_OVERRIDE: stale } });
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(scratchHome(output), "attachment-observed.json"), "utf8")).pin, null);
  assert.equal(receipt.model_override, undefined);
  assert.equal(receipt.native_request_budget.model_override, undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(output, "launch.json"), "utf8")).model_override, undefined);
  // This call's own arguments win over whatever it inherited.
  const own = pinnedRun("pin_ok", { env: { ZCODE_WRAPPER_MODEL_OVERRIDE: '{"providerId":"other","modelId":"other","reasoningLevel":"low"}' } });
  assert.equal(own.receipt.model, "GLM-5.4");
});
