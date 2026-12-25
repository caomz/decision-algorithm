"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { safeCmdArgument, npmShimEntry, mmxPackageEntry, linkedEntry, cliLaunch, withFetchLimitHint, findMmx, terminateChildTree } = require(path.join(__dirname, "..", "scripts", "mmx-chat.js"));

const fixturePreload = require.resolve("./fixtures/native-budget-fixture.cjs");
const budgetFixture = require(fixturePreload);
const skillRoot = path.resolve(__dirname, "..");
const wrapper = path.join(skillRoot, "scripts", "mmx-chat.js");
const profile = path.join(skillRoot, "profiles", "local.json");
const defaultProfile = JSON.parse(fs.readFileSync(profile, "utf8"));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "mmx-contract-"));
const binDir = path.join(root, "bin");
const wrapperTmp = path.join(root, "wrapper-tmp");
const promptPath = path.join(root, "prompt.txt");
const systemPath = path.join(root, "system.txt");
const argsDumpPath = path.join(root, "args.json");
const invocationLog = path.join(root, "invocations.txt");
const overrideProfilePath = path.join(root, "profile.json");
const messagesDumpPath = path.join(root, "messages.json");
const childPidPath = path.join(root, "child.pid");
const fakeJsPath = path.join(root, "fake-mmx.cjs");
// Never created: keeps the wrapper away from the real ~/.mmx/config.json.
const absentConfigDir = path.join(root, "mmx-config-absent");
const fixtureHome = path.join(root, "home");
const fixtureEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:(?:https?|all|no)_proxy$|minimax_|mmx_|node_options$)/i.test(key)));
Object.assign(fixtureEnv, { HOME: fixtureHome, USERPROFILE: fixtureHome });
const fakeMmxPath = path.join(binDir, process.platform === "win32" ? "mmx.cmd" : "mmx");

fs.mkdirSync(binDir);
fs.mkdirSync(wrapperTmp);

fs.writeFileSync(fakeJsPath, `
"use strict";
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
if (process.env.FAKE_INVOCATIONS) fs.appendFileSync(process.env.FAKE_INVOCATIONS, args.slice(0, 2).join(" ") + "\\n");
if (process.env.FAKE_ARGS_DUMP) fs.writeFileSync(process.env.FAKE_ARGS_DUMP, JSON.stringify(args));
if (process.env.FAKE_ENV_DUMP) fs.writeFileSync(process.env.FAKE_ENV_DUMP, JSON.stringify({
  argv: args,
  minimax_base_url: process.env.MINIMAX_BASE_URL ?? null,
  undici_path: process.env.MMX_CHAT_UNDICI_PATH || null,
  https_proxy_set: Boolean(process.env.HTTPS_PROXY),
  guard: globalThis.__fakeGuard ?? null,
  request_wait: globalThis.__fakeWait ?? null,
}));
const messageIndex = args.indexOf("--messages-file");
if (messageIndex >= 0 && process.env.FAKE_MESSAGES_DUMP) {
  fs.writeFileSync(process.env.FAKE_MESSAGES_DUMP, fs.readFileSync(args[messageIndex + 1]));
}
const ok = {
  content: [{ type: "text", text: process.env.FAKE_TEXT || "MMX_OK" }],
  model: process.env.FAKE_MODEL || "MiniMax-M3",
  stop_reason: process.env.FAKE_STOP || "end_turn",
  usage: { input_tokens: 12, output_tokens: 3 },
  base_resp: { status_code: 0, status_msg: "" }
};
switch (process.env.FAKE_MODE || "success") {
  case "success": process.stdout.write(JSON.stringify(ok)); break;
  case "cached_usage":
    ok.usage.input_tokens = 41;
    ok.usage.cache_read_input_tokens = 4672;
    ok.usage.cache_creation_input_tokens = 0;
    process.stdout.write(JSON.stringify(ok));
    break;
  case "invalid_cache_usage":
    ok.usage.cache_read_input_tokens = "4672";
    ok.usage.cache_creation_input_tokens = -1;
    process.stdout.write(JSON.stringify(ok));
    break;
  case "second_model_fetch":
    fetch("https://mmx-fixture.invalid/anthropic/v1/messages", {method:"POST", body:'{"max_tokens":16}'})
      .catch(() => {}).then(() => process.stdout.write(JSON.stringify(ok)));
    break;
  case "prefix": process.stdout.write("Detecting region...\\n" + JSON.stringify(ok)); break;
  case "truncated": ok.stop_reason = "max_tokens"; process.stdout.write(JSON.stringify(ok)); break;
  case "auth": process.stderr.write(JSON.stringify({ error: { code: 3, message: "No credentials" } })); process.exitCode = 3; break;
  case "api_stdout": process.stdout.write(JSON.stringify({ error: { code: 500, message: "upstream failed", hint: "retry" } })); process.exitCode = 1; break;
  // Verbatim mmx-cli 1.0.29 stderr for a real HTTP 404 (captured 2026-11-19).
  case "http_404": process.stderr.write(JSON.stringify({ error: { code: 1, message: "API error: HTTP 404 (HTTP 404)" } })); process.exitCode = 1; break;
  case "network": process.stderr.write(JSON.stringify({ error: { code: 6, message: "Network request failed." } })); process.exitCode = 6; break;
  case "api_stderr": process.stderr.write(JSON.stringify({ error: { code: 500, message: "Bearer synthetic-authorization-value and private prompt", hint: "sk-synthetic-secret" } })); process.exitCode = 1; break;
  case "quota": process.exitCode = 4; break;
  case "quota_detail": process.stderr.write(JSON.stringify(JSON.parse(process.env.QUOTA_DETAIL))); process.exitCode = 4; break;
  case "quota_api": process.stderr.write(JSON.stringify({ error: { code: 429 } })); process.exitCode = 1; break;
  case "base_error": process.stdout.write(JSON.stringify({ base_resp: { status_code: 1001, status_msg: "bad request" } })); process.exitCode = 1; break;
  case "schema": process.stdout.write(JSON.stringify({ content: [], model: "MiniMax-M3" })); break;
  case "missing_usage": delete ok.usage; process.stdout.write(JSON.stringify(ok)); break;
  case "missing_model": delete ok.model; process.stdout.write(JSON.stringify(ok)); break;
  case "missing_stop": delete ok.stop_reason; process.stdout.write(JSON.stringify(ok)); break;
  case "invalid": process.stdout.write("not-json"); process.exitCode = 1; break;
  case "empty": process.stderr.write("no output"); process.exitCode = 1; break;
  case "nonzero_success": process.stdout.write(JSON.stringify(ok)); process.exitCode = 2; break;
  case "large": {
    ok.content[0].text = "中".repeat(420000);
    process.stderr.write("x".repeat(1200000));
    process.stdout.write(JSON.stringify(ok));
    break;
  }
  case "string_status": ok.base_resp.status_code = "500"; process.stdout.write(JSON.stringify(ok)); break;
  case "string_error": process.stdout.write(JSON.stringify({ error: { code: "429" } })); break;
  case "array_response": process.stdout.write(JSON.stringify([ok])); break;
  case "tool_block": ok.content.push({type: "tool_use", id: "fake"}); process.stdout.write(JSON.stringify(ok)); break;
  case "thinking_only": ok.content = [{type: "thinking", thinking: "internal"}]; process.stdout.write(JSON.stringify(ok)); break;
  case "thinking_only_truncated": ok.content = [{type: "thinking", thinking: "internal"}]; ok.stop_reason = "max_tokens"; process.stdout.write(JSON.stringify(ok)); break;
  case "split_utf8": {
    const data = Buffer.from(JSON.stringify(ok));
    const at = data.indexOf(Buffer.from("中")) + 1;
    process.stdout.write(data.subarray(0, at), () => process.stdout.write(data.subarray(at)));
    break;
  }
  case "unexpected_file": {
    fs.writeFileSync(require("node:path").join(require("node:path").dirname(args[messageIndex + 1]), "unexpected-marker.txt"), "leave me");
    process.stdout.write(JSON.stringify(ok)); break;
  }
  case "hang": setInterval(() => {}, 1000); break;
  case "alter_slot_owner":
    fs.writeFileSync(process.env.FAKE_SLOT_OWNER, "replacement owner");
    process.stdout.write(JSON.stringify(ok));
    break;
  case "tree_hang": {
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
    fs.writeFileSync(process.env.FAKE_CHILD_PID, String(child.pid));
    setInterval(() => {}, 1000);
    break;
  }
  case "orphan_child": {
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
    fs.writeFileSync(process.env.FAKE_CHILD_PID, String(child.pid));
    child.unref();
    process.stdout.write(JSON.stringify(ok));
    break;
  }
  default: process.stderr.write("unknown fake mode"); process.exitCode = 2;
}
`, "utf8");

budgetFixture.install(binDir, fakeJsPath);

function writeInputs(prompt = "hello", system = null) {
  fs.writeFileSync(promptPath, prompt, "utf8");
  if (system === null) {
    try { fs.unlinkSync(systemPath); } catch {}
  } else {
    fs.writeFileSync(systemPath, system, "utf8");
  }
}

function runWrapper(args = [], extraEnv = {}, includeFake = true) {
  fs.writeFileSync(invocationLog, "");
  const env = {
    ...fixtureEnv,
    PATH: includeFake ? `${binDir}${path.delimiter}${process.env.PATH || ""}` : "",
    TMPDIR: wrapperTmp,
    TMP: wrapperTmp,
    TEMP: wrapperTmp,
    MMX_CONFIG_DIR: absentConfigDir,
    FAKE_ARGS_DUMP: argsDumpPath,
    FAKE_INVOCATIONS: invocationLog,
    FAKE_MESSAGES_DUMP: messagesDumpPath,
    ...extraEnv,
  };
  return spawnSync(process.execPath, ["--require", fixturePreload, wrapper, ...args], {
    env, encoding: "utf8", timeout: 15000, maxBuffer: 16 * 1024 * 1024,
  });
}

function runChat(extraArgs = [], extraEnv = {}) {
  return runWrapper(["--prompt-file", promptPath, ...extraArgs], extraEnv);
}

function jsonResult(run) {
  assert.notEqual(run.stdout.trim(), "", `empty stdout; stderr=${run.stderr}`);
  return JSON.parse(run.stdout);
}

function unlinkKnown(p) {
  try { fs.unlinkSync(p); } catch {}
}

after(() => {
  unlinkKnown(promptPath);
  unlinkKnown(systemPath);
  unlinkKnown(argsDumpPath);
  unlinkKnown(invocationLog);
  unlinkKnown(overrideProfilePath);
  unlinkKnown(messagesDumpPath);
  unlinkKnown(childPidPath);
  unlinkKnown(fakeMmxPath);
  unlinkKnown(fakeJsPath);
  try { fs.rmdirSync(wrapperTmp); } catch {}
  try { fs.rmdirSync(binDir); } catch {}
  try { fs.rmdirSync(root); } catch {}
});

test("version remains a plain-text compatibility exception", () => {
  const run = runWrapper(["--version"]);
  assert.equal(run.status, 0);
  assert.equal(run.stdout, "mmx-chat 2.8.6\n");
});

test("the version constant and the SKILL.md frontmatter stay in sync", () => {
  const frontmatter = /^version:\s*(\S+)\s*$/m.exec(fs.readFileSync(path.join(skillRoot, "SKILL.md"), "utf8"));
  const constant = /^const VERSION = "([^"]+)";$/m.exec(fs.readFileSync(wrapper, "utf8"));
  assert.ok(frontmatter, "SKILL.md has no version frontmatter");
  assert.ok(constant, "mmx-chat.js has no VERSION constant");
  assert.equal(frontmatter[1], constant[1]);
});

test("success preserves the public JSON schema and skips auth status", () => {
  writeInputs("hello");
  const model = defaultProfile.model ?? "MiniMax-M3";
  const wireBudget = model === "MiniMax-M4" ? Math.min(defaultProfile.max_tokens, 262144) : defaultProfile.max_tokens;
  const run = runChat([], { FAKE_MODEL: model, MINIMAX_BASE_URL: undefined,
    ...Object.fromEntries(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"].map(key => [key, undefined])) });
  assert.equal(run.status, 0);
  assert.equal(run.stderr, "");
  const { elapsed_ms: elapsed, wire_response: wireResponse, ...receipt } = jsonResult(run);
  assert.equal(wireResponse.format, "other"); // The JSON fixture omits Content-Type.
  assert.ok(Number.isSafeInteger(wireResponse.headers_ms) && wireResponse.headers_ms >= 0);
  assert.ok(Number.isSafeInteger(elapsed) && elapsed >= 0);
  assert.deepEqual(receipt, {
    status: "ok", exit_code: 0, requested_model: defaultProfile.model, cli_invoked: true, text: "MMX_OK", model,
    model_identity_source: "response.model", stop_reason: "end_turn", complete: true,
    input_tokens: 12, output_tokens: 3, cache_read_input_tokens: null, cache_creation_input_tokens: null, truncated: false,
    request_timeout_seconds: 500, wrapper_timeout_seconds: 530,
    native_request_budget: {
      scope: "native_fetch", limit: 1, attempts: 1, blocked: false, verified: true,
      max_output_tokens: defaultProfile.max_tokens, wire_max_output_tokens: wireBudget, output_limit_verified: true, cli_version: "1.0.29",
      entry_sha256: createHash("sha256").update(fs.readFileSync(findMmx(process.platform, binDir).argsPrefix[0])).digest("hex"),
    },
    fetch_timeout_guard: "preloaded", base_url_env: "unset",
    launch_resolution: {
      source: "path", path_launcher: null, bypassed: false, roots: [],
      audited_entry: fs.realpathSync(path.join(binDir, "node_modules/mmx-cli/dist/mmx.mjs")),
    },
  });
  const args = JSON.parse(fs.readFileSync(argsDumpPath, "utf8"));
  assert.deepEqual(args.slice(0, 2), ["text", "chat"]);
  assert.ok(!args.includes("--quiet"));
  assert.equal(fs.readFileSync(invocationLog, "utf8"), "text chat\n");
  assert.equal(args[args.indexOf("--max-tokens") + 1], String(wireBudget));
  assert.equal(args[args.indexOf("--timeout") + 1], "500");
  assert.equal(JSON.parse(fs.readFileSync(profile, "utf8")).wrapper_timeout_seconds, 530);
});

test("a blocked second native fetch invalidates even a successful CLI envelope", () => {
  writeInputs("single model fetch");
  const result = jsonResult(runChat([], { FAKE_MODE: "second_model_fetch" }));
  assert.equal(result.status, "native_budget_exceeded");
  assert.equal(result.native_request_budget.attempts, 1);
  assert.equal(result.native_request_budget.blocked, true);
  assert.equal(result.cli_invoked, true);
});

test("BOM, Chinese, shell metacharacters, system, and model are preserved without argv leakage", () => {
  const prompt = "\ufeff中文 $() `tick` 'single' \"double\"";
  const system = "system 中文";
  writeInputs(prompt, system);
  const run = runChat(["--system-file", systemPath, "--model", "MiniMax-M2.7"], { FAKE_MODEL: "MiniMax-M2.7" });
  assert.equal(run.status, 0);
  const messages = JSON.parse(fs.readFileSync(messagesDumpPath, "utf8"));
  assert.deepEqual(messages, [
    { role: "system", content: system },
    { role: "user", content: prompt.slice(1) },
  ]);
  const args = JSON.parse(fs.readFileSync(argsDumpPath, "utf8"));
  assert.ok(!args.join(" ").includes("中文"));
  assert.ok(args.includes("MiniMax-M2.7"));
});

test("requested model fallback adds a warning without changing ok status", () => {
  writeInputs("model test");
  const result = jsonResult(runChat(["--model", "Unknown-Model"]));
  assert.equal(result.status, "ok");
  assert.match(result.warning, /requested model was not used/);
  assert.equal(result.requested_model, "Unknown-Model");
  assert.equal(result.model, "MiniMax-M3");
});

test("leading CLI noise is tolerated and max_tokens is marked truncated", () => {
  writeInputs("noise");
  assert.equal(jsonResult(runChat([], { FAKE_MODE: "prefix" })).status, "ok");
  const truncated = jsonResult(runChat([], { FAKE_MODE: "truncated" }));
  assert.equal(truncated.status, "ok");
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.complete, false);
});

test("missing upstream usage remains schema-compatible with null token counts", () => {
  writeInputs("missing usage");
  const result = jsonResult(runChat([], { FAKE_MODE: "missing_usage" }));
  assert.equal(result.status, "ok");
  assert.equal(result.input_tokens, null);
  assert.equal(result.output_tokens, null);
  assert.equal(result.cache_read_input_tokens, null);
  assert.equal(result.cache_creation_input_tokens, null);
});

test("native cache counters remain distinct from uncached input tokens and preserve zero", () => {
  writeInputs("synthetic cache");
  const result = jsonResult(runChat([], { FAKE_MODE: "cached_usage" }));
  assert.equal(result.status, "ok");
  assert.equal(result.input_tokens, 41);
  assert.equal(result.output_tokens, 3);
  assert.equal(result.cache_read_input_tokens, 4672);
  assert.equal(result.cache_creation_input_tokens, 0);
});

test("invalid optional cache counters are unknown and do not change verdict or core usage", () => {
  writeInputs("synthetic cache");
  const result = jsonResult(runChat([], { FAKE_MODE: "invalid_cache_usage" }));
  assert.equal(result.status, "ok");
  assert.equal(result.input_tokens, 12);
  assert.equal(result.output_tokens, 3);
  assert.equal(result.cache_read_input_tokens, null);
  assert.equal(result.cache_creation_input_tokens, null);
});

test("chat error code 3 maps directly to auth_error without a preflight", () => {
  writeInputs("auth");
  const run = runChat([], { FAKE_MODE: "auth" });
  assert.equal(run.status, 1);
  const result = jsonResult(run);
  assert.equal(result.status, "auth_error");
  assert.equal(result.exit_code, 3);
  assert.equal(fs.readFileSync(invocationLog, "utf8"), "text chat\n");
});

test("API, base_resp, invalid JSON, empty stdout, and nonzero success are classified", () => {
  writeInputs("errors");
  assert.equal(jsonResult(runChat([], { FAKE_MODE: "api_stdout" })).status, "api_error");
  const stderrError = jsonResult(runChat([], { FAKE_MODE: "api_stderr" }));
  assert.equal(stderrError.status, "api_error");
  assert.doesNotMatch(JSON.stringify(stderrError), /Bearer|synthetic-secret|private prompt/);
  assert.equal(jsonResult(runChat([], { FAKE_MODE: "base_error" })).status, "api_error");
  assert.equal(jsonResult(runChat([], { FAKE_MODE: "schema" })).status, "schema_mismatch");
  assert.equal(jsonResult(runChat([], { FAKE_MODE: "invalid" })).status, "invalid_json");
  assert.equal(jsonResult(runChat([], { FAKE_MODE: "empty" })).status, "empty_stdout");
  assert.equal(jsonResult(runChat([], { FAKE_MODE: "nonzero_success" })).status, "api_error");
});

test("complete prompt and system are forwarded beyond the old byte limits", () => {
  const prompt = "中".repeat(100000);
  const system = "s".repeat(65537);
  writeInputs(prompt, system);
  assert.equal(jsonResult(runChat(["--system-file", systemPath])).status, "ok");
  const messages = JSON.parse(fs.readFileSync(messagesDumpPath, "utf8"));
  assert.equal(messages[0].content, system);
  assert.equal(messages[1].content, prompt);
});

test("timeout flags win over the environment, which wins over the profile", () => {
  writeInputs("timeouts");
  const args = JSON.parse(fs.readFileSync(argsDumpPath, "utf8"));
  assert.equal(args[args.indexOf("--timeout") + 1], "500");
  assert.equal(jsonResult(runChat(["--timeout", "7"], { MMX_CHAT_REQ_TIMEOUT: "70" })).status, "ok");
  const flagged = JSON.parse(fs.readFileSync(argsDumpPath, "utf8"));
  assert.equal(flagged[flagged.indexOf("--timeout") + 1], "7");
  const fromEnv = jsonResult(runChat([], { MMX_CHAT_REQ_TIMEOUT: "70" }));
  assert.equal(fromEnv.status, "ok");
  const envArgs = JSON.parse(fs.readFileSync(argsDumpPath, "utf8"));
  assert.equal(envArgs[envArgs.indexOf("--timeout") + 1], "70");
  for (const invalid of ["0", "1.2", "abc", "3601"]) {
    assert.equal(jsonResult(runChat(["--timeout", invalid])).status, "usage_error");
    assert.equal(jsonResult(runChat(["--wrap-timeout", invalid])).status, "usage_error");
  }
  assert.equal(jsonResult(runChat(["--timeout", "100", "--wrap-timeout", "100"])).status, "usage_error");
});

test("thinking without text is a budget problem only when the model hit max_tokens", () => {
  writeInputs("thinking");
  const exhausted = jsonResult(runChat([], { FAKE_MODE: "thinking_only_truncated" }));
  assert.equal(exhausted.status, "thinking_budget_exhausted");
  assert.equal(exhausted.stop_reason, "max_tokens");
  assert.equal(exhausted.truncated, true);
  assert.equal(exhausted.complete, false);
  assert.deepEqual(exhausted.content_block_types, ["thinking"]);
  assert.match(exhausted.note, /--max-tokens/);
  const drifted = jsonResult(runChat([], { FAKE_MODE: "thinking_only" }));
  assert.equal(drifted.status, "schema_mismatch");
  assert.equal(drifted.stop_reason, "end_turn");
  assert.equal(drifted.complete, false);
  assert.deepEqual(drifted.content_block_types, ["thinking"]);
});

test("auth and timeout failures carry an actionable instruction", () => {
  writeInputs("auth");
  const auth = jsonResult(runChat([], { FAKE_MODE: "auth" }));
  assert.equal(auth.status, "auth_error");
  assert.match(auth.error, /mmx auth login/);
  const timedOut = jsonResult(runChat([], { FAKE_MODE: "quota" }));
  assert.equal(timedOut.status, "quota_error");
});

test("full output survives the old combined capture limit", () => {
  writeInputs("large output");
  const run = runChat([], { FAKE_MODE: "large", MMX_CHAT_MAX_CAPTURE_BYTES: "128" });
  assert.equal(run.status, 0);
  assert.equal(jsonResult(run).text, "中".repeat(420000));
  assert.equal(run.stderr, "");
});

test("profile and explicit overrides determine effective request args", () => {
  writeInputs("profile");
  fs.writeFileSync(overrideProfilePath, JSON.stringify({
    format: 1, model: "MiniMax-M3", max_tokens: 4000, request_timeout_seconds: 10, wrapper_timeout_seconds: 15,
  }));
  const overBudget = jsonResult(runChat(["--profile-file", overrideProfilePath, "--max-tokens", "5000"]));
  assert.equal(overBudget.status, "usage_error");
  assert.equal(fs.readFileSync(invocationLog, "utf8"), "");
  const result = jsonResult(runChat(["--profile-file", overrideProfilePath, "--max-tokens", "3500"]));
  assert.equal(result.requested_model, "MiniMax-M3");
  const args = JSON.parse(fs.readFileSync(argsDumpPath, "utf8"));
  assert.equal(args[args.indexOf("--max-tokens") + 1], "3500");
  assert.equal(args[args.indexOf("--timeout") + 1], "10");
  for (const invalid of ["0", "1.2", "1e3", "9007199254740992"]) {
    assert.equal(jsonResult(runChat(["--max-tokens", invalid])).status, "usage_error");
    assert.equal(fs.readFileSync(invocationLog, "utf8"), "");
  }
});

test("MiniMax-M4 applies its API cap to default and explicit wrapper budgets", () => {
  writeInputs("M4 output budget");
  fs.writeFileSync(overrideProfilePath, JSON.stringify({
    format: 1, model: "MiniMax-M4", max_tokens: 524288, request_timeout_seconds: 500, wrapper_timeout_seconds: 530,
  }));
  const baseArgs = ["--profile-file", overrideProfilePath];
  for (const [flag, budget, expected] of [[[], 524288, 262144], [["--max-tokens", "524288"], 524288, 262144],
    [["--max-tokens", "8192"], 8192, 8192]]) {
    const receipt = jsonResult(runChat([...baseArgs, ...flag], { FAKE_MODEL: "MiniMax-M4" }));
    assert.equal(receipt.status, "ok");
    assert.equal(receipt.requested_model, "MiniMax-M4");
    assert.equal(receipt.model, "MiniMax-M4");
    assert.equal(receipt.native_request_budget.max_output_tokens, budget);
    assert.equal(receipt.native_request_budget.wire_max_output_tokens, expected);
    assert.equal(receipt.native_request_budget.output_limit_verified, true);
    const args = JSON.parse(fs.readFileSync(argsDumpPath, "utf8"));
    assert.equal(args[args.indexOf("--max-tokens") + 1], String(expected));
  }
  const excessive = jsonResult(runChat(baseArgs, { FAKE_WIRE_TOKENS: "262145" }));
  assert.equal(excessive.status, "native_budget_exceeded");
  assert.equal(excessive.native_request_budget.attempts, 0);
  assert.equal(fs.readFileSync(invocationLog, "utf8"), "");
});

test("an observed body deadline keeps timeout status and the native exit code", () => {
  writeInputs("response body deadline");
  const receipt = jsonResult(runChat([], { FAKE_NATIVE_HTTP: '{"status":200}', FAKE_BODY_DEADLINE: "1" }));
  assert.equal(receipt.status, "timeout");
  assert.equal(receipt.exit_code, 1);
  assert.equal(receipt.provider_failure.http_status, 200);
  assert.equal(receipt.native_request_budget.attempts, 1);
  assert.deepEqual(receipt.transport_diagnostic, { stage: "read_response_body", classification: "request_deadline" });
});

test("an HTTP 429 with a broken body cannot be treated as a retryable rejection", () => {
  writeInputs("broken response");
  for (const deadline of [false, true]) {
    const run = runChat([], { FAKE_NATIVE_HTTP: '{"status":429,"disconnect":true}', FAKE_BODY_DEADLINE: deadline ? "1" : "" });
    const receipt = jsonResult(run);
    assert.equal(receipt.status, deadline ? "timeout" : "api_error");
    assert.equal(receipt.provider_failure.http_status, 429);
    assert.equal(receipt.provider_failure.retryable, false);
    assert.equal(receipt.quota_cause, undefined);
    assert.equal(receipt.transport_diagnostic.classification, deadline ? "request_deadline" : "connection_closed");
    assert.equal(receipt.native_request_budget.attempts, 1);
    assert.doesNotMatch(run.stdout, /synthetic-private/);
  }
});

test("timeout ordering is validated and a hung process is terminated", () => {
  writeInputs("hang");
  const bad = jsonResult(runChat([], { MMX_CHAT_REQ_TIMEOUT: "2", MMX_CHAT_WRAP_TIMEOUT: "1" }));
  assert.equal(bad.status, "usage_error");

  const run = runChat([], {
    FAKE_MODE: "hang", MMX_CHAT_REQ_TIMEOUT: "1", MMX_CHAT_WRAP_TIMEOUT: "2",
  });
  assert.equal(run.status, 1);
  assert.equal(jsonResult(run).status, "timeout");
});

test("a timed-out subprocess tree does not survive the wrapper", async () => {
  writeInputs("tree hang");
  unlinkKnown(childPidPath);
  const run = runChat([], {
    FAKE_MODE: "tree_hang", FAKE_CHILD_PID: childPidPath,
    MMX_CHAT_REQ_TIMEOUT: "1", MMX_CHAT_WRAP_TIMEOUT: "2",
  });
  assert.equal(jsonResult(run).status, "timeout");
  const pid = Number(fs.readFileSync(childPidPath, "utf8"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  assert.equal(alive, false, `descendant process ${pid} survived timeout`);
});

test("missing CLI and argument failures remain structured", () => {
  writeInputs("args");
  assert.equal(jsonResult(runWrapper(["--prompt-file", promptPath], {}, false)).status, "cli_missing");
  assert.equal(jsonResult(runWrapper([])).status, "usage_error");
  assert.equal(jsonResult(runChat(["--model", "bad model"])).status, "invalid_model");
  assert.equal(jsonResult(runChat(["--tool", "{}"])).status, "usage_error");
});

test("wrapper internal temp directory is empty after a normal request", () => {
  writeInputs("cleanup");
  assert.equal(jsonResult(runChat()).status, "ok");
  assert.deepEqual(fs.readdirSync(wrapperTmp), []);
});

test("wrapper internal temp directory is empty after an API failure", () => {
  writeInputs("cleanup failure");
  assert.equal(jsonResult(runChat([], { FAKE_MODE: "api_stdout" })).status, "api_error");
  assert.deepEqual(fs.readdirSync(wrapperTmp), []);
});

test("UTF-16, invalid UTF-8, and NUL input return unsupported_encoding", () => {
  for (const bytes of [[0xff,0xfe,0x41,0], [0xc3,0x28], [0x41,0,0x42]]) {
    fs.writeFileSync(promptPath, Buffer.from(bytes));
    assert.equal(jsonResult(runChat()).status, "unsupported_encoding");
  }
});

test("multiline emoji, CRLF, and shell syntax remain literal", () => {
  const marker = path.join(root, "shell-must-not-run");
  const prompt = `中文😀\r\nsecond line\n"quotes" \`tick\` $(touch ${marker})`;
  writeInputs(prompt);
  assert.equal(jsonResult(runChat()).status, "ok");
  const messages = JSON.parse(fs.readFileSync(messagesDumpPath, "utf8"));
  assert.equal(messages[0].content, prompt);
  assert.equal(fs.existsSync(marker), false);
});

test("UTF-8 is decoded after all output chunks", () => {
  writeInputs("split response");
  const split = jsonResult(runChat([], { FAKE_MODE: "split_utf8", FAKE_TEXT: "中文😀" }));
  assert.equal(split.text, "中文😀");
});

test("Windows path and command branch mock covers exe, npm shim, batch, and unsafe path", () => {
  assert.equal(safeCmdArgument("C:\\Program Files\\中文\\mmx.cmd"), true);
  for (const bad of ["&", "%", "!", "(", ")", "^", "\""]) assert.equal(safeCmdArgument("C:\\bad" + bad + "\\mmx.cmd"), false);
  const found = new Set(["C:\\Program Files\\MMX\\mmx.exe", "D:\\npm\\mmx.cmd"]);
  const fakeFs = { constants: { F_OK: 0, X_OK: 1 }, accessSync(p) { if (!found.has(p)) throw Error("missing"); } };
  const lookup = resolver => findMmx("win32", "C:\\Program Files\\MMX;D:\\npm", fakeFs, resolver, "C:\\Node\\node.exe");
  assert.deepEqual(lookup(() => null), { cmd: "C:\\Program Files\\MMX\\mmx.exe", argsPrefix: [], shell: false });
  found.delete("C:\\Program Files\\MMX\\mmx.exe");
  assert.deepEqual(lookup(() => "D:\\npm\\node_modules\\mmx-cli\\dist\\mmx.mjs"), {
    cmd: "C:\\Node\\node.exe", argsPrefix: ["D:\\npm\\node_modules\\mmx-cli\\dist\\mmx.mjs"], shell: false,
  });
  assert.deepEqual(lookup(() => null), { cmd: "D:\\npm\\mmx.cmd", argsPrefix: [], shell: true });
  found.add("E:\\unsafe&name\\mmx.bat");
  assert.deepEqual(findMmx("win32", "E:\\unsafe&name", fakeFs, () => null), { unsafe: true });
});

test("npm shim resolution requires package metadata and exact entry", () => {
  const npmDir = path.join(root, "npm-shim");
  const pkg = path.join(npmDir, "node_modules", "mmx-cli");
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  const shim = path.join(npmDir, "mmx.cmd");
  const entry = path.join(pkg, "dist", "mmx.mjs");
  fs.writeFileSync(shim, '@echo off\r\n"%_prog%" "%dp0%\\node_modules\\mmx-cli\\dist\\mmx.mjs" %*\r\n');
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "mmx-cli", bin: { mmx: "dist/mmx.mjs" } }));
  fs.writeFileSync(entry, "// fake");
  assert.equal(npmShimEntry(shim), entry);
  fs.writeFileSync(shim, "@echo off\r\necho custom wrapper\r\n");
  assert.equal(npmShimEntry(shim), null);
  fs.unlinkSync(entry); fs.unlinkSync(path.join(pkg, "package.json")); fs.unlinkSync(shim);
  for (const dir of [path.join(pkg, "dist"), pkg, path.join(npmDir, "node_modules"), npmDir]) fs.rmdirSync(dir);
});

test("Windows taskkill failure checks result and falls back", () => {
  let fallback = 0;
  const child = { pid: 123, kill() { fallback++; return true; } };
  const calls = [];
  assert.equal(terminateChildTree(child, true, false, "win32", (...args) => { calls.push(args); return { status: 1 }; }), false);
  assert.equal(fallback, 1);
  assert.deepEqual(calls[0][1], ["/PID", "123", "/T", "/F"]);
  assert.equal(calls[0][2].shell, false);
});

test("POSIX CLI path with spaces, Chinese, and metacharacters is direct", () => {
  if (process.platform === "win32") return;
  const specialBin = path.join(root, "bin 中文 & space");
  fs.mkdirSync(specialBin);
  const cli = path.join(specialBin, "mmx");
  const { pkgRoot, pkgBin, entry } = budgetFixture.install(specialBin, fakeJsPath);
  writeInputs("special path");
  assert.equal(jsonResult(runChat([], { PATH: `${specialBin}${path.delimiter}${process.env.PATH || ""}` })).status, "ok");
  removeFakePackage(pkgRoot, pkgBin, entry);
});

test("launch error yields one JSON object", () => {
  if (process.platform === "win32") return;
  const bin = path.join(root, "broken-bin"); fs.mkdirSync(bin);
  const cli = path.join(bin, "mmx");
  fs.writeFileSync(cli, "#!/definitely/missing/interpreter\n", { mode: 0o755 });
  writeInputs("launch failure");
  const run = runChat([], { PATH: bin });
  assert.equal(jsonResult(run).status, "native_budget_unavailable");
  assert.equal(run.stdout.trim().split(/\r?\n/).length, 1);
  fs.unlinkSync(cli); fs.rmdirSync(bin);
});

// A user-owned launcher on PATH cannot carry the fetch guard, because the
// guard is preloaded into a Node child. When the launcher demonstrably wraps
// the audited package entry, the audited entry runs instead; the receipt
// records that the launcher was bypassed.
function withLauncher(body, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "mmx");
  fs.writeFileSync(file, body, { mode: 0o755 });
  return { dir, file };
}

test("a PATH launcher that wraps the audited entry is bypassed and the audited entry runs", () => {
  if (process.platform === "win32") return;
  const auditedEntry = path.join(binDir, "node_modules/mmx-cli/dist/mmx.mjs");
  const marker = path.join(root, "launcher-ran.marker");
  const launcher = withLauncher(`#!/bin/sh\ntouch "${marker}"\nexec "${process.execPath}" "${auditedEntry}" "$@"\n`, "launcher-bin");
  writeInputs("launcher bypass");
  const run = runChat([], {
    PATH: `${launcher.dir}${path.delimiter}${binDir}${path.delimiter}${process.env.PATH || ""}`,
    MMX_NPM_GLOBAL_ROOT: binDir,
  });
  const result = jsonResult(run);
  assert.equal(result.status, "ok");
  assert.equal(result.cli_invoked, true);
  assert.equal(result.launch_resolution.source, "audited_package_fallback");
  assert.equal(result.launch_resolution.bypassed, true);
  assert.equal(result.launch_resolution.path_launcher, launcher.file);
  assert.equal(result.launch_resolution.audited_entry, fs.realpathSync(auditedEntry));
  assert.equal(result.fetch_timeout_guard, "preloaded");
  // The launcher must not run at all: it would carry its own environment and
  // arguments, which the bypass does not apply.
  assert.equal(fs.existsSync(marker), false, "the PATH launcher must not be executed");
  fs.unlinkSync(launcher.file); fs.rmdirSync(launcher.dir);
});

test("a launcher that injects its own arguments is still bypassed with the wrapper's arguments", () => {
  if (process.platform === "win32") return;
  const auditedEntry = path.join(binDir, "node_modules/mmx-cli/dist/mmx.mjs");
  const launcher = withLauncher(
    `#!/bin/sh\nexec "${process.execPath}" "${auditedEntry}" --max-tokens 128 "$@"\n`, "injecting-launcher-bin");
  writeInputs("launcher with injected defaults");
  const run = runChat([], {
    PATH: `${launcher.dir}${path.delimiter}${binDir}${path.delimiter}${process.env.PATH || ""}`,
    MMX_NPM_GLOBAL_ROOT: binDir,
  });
  const result = jsonResult(run);
  assert.equal(result.status, "ok");
  assert.equal(result.launch_resolution.bypassed, true);
  // The wrapper always passes its own budget, so the injected default cannot win.
  const args = JSON.parse(fs.readFileSync(argsDumpPath, "utf8"));
  assert.equal(args[args.indexOf("--max-tokens") + 1], String(result.native_request_budget.wire_max_output_tokens));
  assert.notEqual(result.native_request_budget.wire_max_output_tokens, 128);
  fs.unlinkSync(launcher.file); fs.rmdirSync(launcher.dir);
});

test("a PATH launcher that does not wrap the audited entry is never replaced", () => {
  if (process.platform === "win32") return;
  const launcher = withLauncher("#!/bin/sh\nexec /bin/echo other-program\n", "foreign-launcher-bin");
  writeInputs("foreign launcher");
  const run = runChat([], {
    PATH: `${launcher.dir}${path.delimiter}${binDir}${path.delimiter}${process.env.PATH || ""}`,
    MMX_NPM_GLOBAL_ROOT: binDir,
  });
  const result = jsonResult(run);
  assert.equal(result.status, "native_budget_unavailable");
  assert.equal(result.reason, "unverified_launcher");
  assert.equal(result.cli_invoked, false);
  assert.match(result.error, /--cli-entry/);
  assert.equal(result.launch_resolution.bypassed, false);
  fs.unlinkSync(launcher.file); fs.rmdirSync(launcher.dir);
});

test("a launcher that only mentions the audited entry is never replaced", () => {
  if (process.platform === "win32") return;
  const auditedEntry = path.join(binDir, "node_modules/mmx-cli/dist/mmx.mjs");
  const launcher = withLauncher(
    `#!/bin/sh\n# this script used to call ${auditedEntry}\nexec /bin/echo other-program\n`, "mentioning-launcher-bin");
  writeInputs("mentioning launcher");
  const run = runChat([], {
    PATH: `${launcher.dir}${path.delimiter}${binDir}${path.delimiter}${process.env.PATH || ""}`,
    MMX_NPM_GLOBAL_ROOT: binDir,
  });
  const result = jsonResult(run);
  assert.equal(result.status, "native_budget_unavailable");
  assert.equal(result.reason, "unverified_launcher");
  assert.equal(result.cli_invoked, false);
  assert.equal(result.launch_resolution.bypassed, false);
  fs.unlinkSync(launcher.file); fs.rmdirSync(launcher.dir);
});

test("the bypass needs an acknowledgement when egress variables are set", () => {
  if (process.platform === "win32") return;
  const auditedEntry = path.join(binDir, "node_modules/mmx-cli/dist/mmx.mjs");
  const launcher = withLauncher(`#!/bin/sh\nexec "${process.execPath}" "${auditedEntry}" "$@"\n`, "egress-launcher-bin");
  writeInputs("egress launcher");
  const env = {
    PATH: `${launcher.dir}${path.delimiter}${binDir}${path.delimiter}${process.env.PATH || ""}`,
    MMX_NPM_GLOBAL_ROOT: binDir,
    HTTPS_PROXY: "http://127.0.0.1:9/",
  };
  const blocked = jsonResult(runChat([], env));
  assert.equal(blocked.status, "native_budget_unavailable");
  assert.equal(blocked.reason, "launcher_environment_differs");
  assert.equal(blocked.cli_invoked, false);
  assert.match(blocked.detail, /MMX_ALLOW_LAUNCHER_BYPASS/);

  const allowed = jsonResult(runChat([], { ...env, MMX_ALLOW_LAUNCHER_BYPASS: "1" }));
  assert.equal(allowed.status, "ok");
  assert.equal(allowed.launch_resolution.bypassed, true);
  fs.unlinkSync(launcher.file); fs.rmdirSync(launcher.dir);
});

test("MMX_REQUIRE_PATH_LAUNCHER keeps the PATH entry authoritative", () => {
  if (process.platform === "win32") return;
  const auditedEntry = path.join(binDir, "node_modules/mmx-cli/dist/mmx.mjs");
  const launcher = withLauncher(`#!/bin/sh\nexec "${process.execPath}" "${auditedEntry}" "$@"\n`, "strict-launcher-bin");
  writeInputs("strict launcher");
  const run = runChat([], {
    PATH: `${launcher.dir}${path.delimiter}${binDir}${path.delimiter}${process.env.PATH || ""}`,
    MMX_NPM_GLOBAL_ROOT: binDir,
    MMX_REQUIRE_PATH_LAUNCHER: "1",
  });
  const result = jsonResult(run);
  assert.equal(result.status, "native_budget_unavailable");
  assert.equal(result.reason, "unverified_launcher");
  assert.equal(result.cli_invoked, false);
  assert.match(result.detail, /MMX_REQUIRE_PATH_LAUNCHER/);
  fs.unlinkSync(launcher.file); fs.rmdirSync(launcher.dir);
});

test("--preflight reports the resolved entry without invoking the CLI", () => {
  if (process.platform === "win32") return;
  const auditedEntry = path.join(binDir, "node_modules/mmx-cli/dist/mmx.mjs");
  const launcher = withLauncher(`#!/bin/sh\nexec "${process.execPath}" "${auditedEntry}" "$@"\n`, "preflight-launcher-bin");
  const run = runWrapper(["--preflight"], {
    PATH: `${launcher.dir}${path.delimiter}${binDir}${path.delimiter}${process.env.PATH || ""}`,
    MMX_NPM_GLOBAL_ROOT: binDir,
  });
  const result = jsonResult(run);
  assert.equal(result.status, "preflight_ok");
  assert.equal(result.cli_invoked, false);
  assert.equal(result.launch_resolution.source, "audited_package_fallback");
  assert.equal(result.launch_resolution.bypassed, true);
  assert.equal(run.status, 0);
  // No request was spent: the fake CLI never ran and no budget was claimed.
  assert.equal(fs.readFileSync(invocationLog, "utf8"), "");
  assert.equal(result.native_request_budget, undefined);
  fs.unlinkSync(launcher.file); fs.rmdirSync(launcher.dir);
});

test("Mac private entry selection preserves the proxy and fails closed on an unsafe config", { skip: process.platform !== "darwin" }, () => {
  const home = fs.mkdtempSync(path.join(root, "configured-home-"));
  const config = path.join(home, "Library/Application Support/Decision Algorithm/mmx-launch.json");
  fs.mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 });
  const entry = path.join(binDir, "node_modules/mmx-cli/dist/mmx.mjs");
  const proxy = "http://proxy.invalid:8080";
  const env = { HOME: home, PATH: "", HTTPS_PROXY: proxy, MINIMAX_BASE_URL: "https://model.invalid/v1" };
  fs.writeFileSync(config, JSON.stringify({ format: 1, cli_entry: entry }), { mode: 0o600 });
  const report = jsonResult(runWrapper(["--preflight"], env));
  assert.equal(report.status, "preflight_ok");
  assert.equal(report.cli_invoked, false);
  assert.equal(report.launch_resolution.source, "mac_config");
  assert.equal(report.fetch_timeout_guard, "proxy_budgeted");
  assert.equal(report.base_url_env, "stripped_v1");
  assert.equal(jsonResult(runWrapper(["--preflight"], { ...env, PATH: binDir })).launch_resolution.source, "path");
  assert.equal(jsonResult(runWrapper(["--preflight"], { ...env, HTTPS_PROXY: undefined })).fetch_timeout_guard, "preloaded");
  assert.equal(jsonResult(runWrapper(["--preflight"], { ...env, MMX_REQUIRE_PATH_LAUNCHER: "1" })).reason, "unverified_launcher");
  const dump = path.join(home, "child-env.json");
  const replied = jsonResult(runChat([], { ...env, FAKE_ENV_DUMP: dump }));
  assert.equal(replied.status, "ok");
  assert.equal(replied.request_timeout_seconds, 500);
  assert.equal(replied.wrapper_timeout_seconds, 530);
  assert.equal(JSON.parse(fs.readFileSync(dump)).https_proxy_set, true);

  fs.chmodSync(config, 0o644);
  const blocked = jsonResult(runWrapper(["--preflight"], env));
  assert.equal(blocked.reason, "invalid_launch_config");
  assert.equal(blocked.cli_invoked, false);
  assert.equal(jsonResult(runWrapper(["--preflight", "--cli-entry", entry], env)).launch_resolution.source, "explicit");
});

test("--preflight reports a missing runtime instead of spending a request", () => {
  const run = runWrapper(["--preflight"], { PATH: "", MMX_NPM_GLOBAL_ROOT: path.join(root, "no-such-root") });
  const result = jsonResult(run);
  assert.equal(result.status, "preflight_failed");
  assert.equal(result.ok, false);
  assert.equal(result.reason, "cli_missing");
  assert.equal(result.cli_invoked, false);
  assert.equal(fs.readFileSync(invocationLog, "utf8"), "");
  assert.equal(run.status, 1);
});

test("--cli-entry accepts the audited package entry and rejects anything else", () => {
  if (process.platform === "win32") return;
  const auditedEntry = path.join(binDir, "node_modules/mmx-cli/dist/mmx.mjs");
  writeInputs("explicit entry");
  const accepted = jsonResult(runChat(["--cli-entry", auditedEntry], {
    PATH: `${path.join(root, "empty-path")}${path.delimiter}${process.env.PATH || ""}`,
  }));
  assert.equal(accepted.status, "ok");
  assert.equal(accepted.launch_resolution.source, "explicit");
  assert.equal(accepted.fetch_timeout_guard, "preloaded");

  const other = path.join(root, "not-the-cli.cjs");
  fs.writeFileSync(other, "module.exports = {};\n");
  const rejected = jsonResult(runChat(["--cli-entry", other], {
    PATH: `${path.join(root, "empty-path")}${path.delimiter}${process.env.PATH || ""}`,
  }));
  assert.equal(rejected.status, "native_budget_unavailable");
  assert.equal(rejected.reason, "unverified_native_entry");
  assert.equal(rejected.cli_invoked, false);
  fs.unlinkSync(other);

  // A path that does not exist must not fall back to another entry.
  const missing = jsonResult(runChat(["--cli-entry", path.join(root, "no-such-entry.mjs")], {
    PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,
  }));
  assert.equal(missing.status, "native_budget_unavailable");
  assert.equal(missing.reason, "unverified_native_entry");
  assert.equal(missing.cli_invoked, false);
});

test("--cli-entry rejects an entry whose content does not match the reviewed digest", () => {
  if (process.platform === "win32") return;
  const tamperedRoot = path.join(root, "tampered", "node_modules", "mmx-cli");
  fs.mkdirSync(path.join(tamperedRoot, "dist"), { recursive: true });
  fs.writeFileSync(path.join(tamperedRoot, "package.json"),
    JSON.stringify({ name: "mmx-cli", version: "1.0.29", bin: { mmx: "dist/mmx.mjs" } }));
  const tamperedEntry = path.join(tamperedRoot, "dist", "mmx.mjs");
  fs.writeFileSync(tamperedEntry, "// tampered content\n");
  writeInputs("tampered entry");
  const result = jsonResult(runChat(["--cli-entry", tamperedEntry], {
    PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,
  }));
  assert.equal(result.status, "native_budget_unavailable");
  assert.equal(result.reason, "unverified_native_entry");
  assert.equal(result.cli_invoked, false);
  fs.unlinkSync(tamperedEntry);
  fs.unlinkSync(path.join(tamperedRoot, "package.json"));
});

test("unexpected temp file is preserved", () => {
  writeInputs("preserve");
  assert.equal(jsonResult(runChat([], { FAKE_MODE: "unexpected_file" })).status, "ok");
  const dirs = fs.readdirSync(wrapperTmp);
  assert.equal(dirs.length, 1);
  const file = path.join(wrapperTmp, dirs[0], "unexpected-marker.txt");
  assert.equal(fs.readFileSync(file, "utf8"), "leave me");
  fs.unlinkSync(file); fs.rmdirSync(path.dirname(file));
});


test("SIGTERM cancellation yields one final JSON object", async () => {
  if (process.platform === "win32") return;
  writeInputs("cancel");
  unlinkKnown(argsDumpPath);
  const env = { ...fixtureEnv, PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,
    TMPDIR: wrapperTmp, TMP: wrapperTmp, TEMP: wrapperTmp, FAKE_MODE: "hang",
    FAKE_ARGS_DUMP: argsDumpPath, FAKE_MESSAGES_DUMP: messagesDumpPath };
  const child = spawn(process.execPath, ["--require", fixturePreload, wrapper, "--prompt-file", promptPath], { env, stdio: ["ignore", "pipe", "pipe"] });
  const chunks = [];
  child.stdout.on("data", chunk => chunks.push(chunk));
  for (let i = 0; i < 40 && !fs.existsSync(argsDumpPath); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(fs.existsSync(argsDumpPath), true);
  child.kill("SIGTERM");
  const exitCode = await new Promise(resolve => child.once("close", resolve));
  assert.equal(exitCode, 1);
  const output = Buffer.concat(chunks).toString("utf8").trim();
  assert.equal(output.split(/\r?\n/).length, 1);
  assert.equal(JSON.parse(output).status, "cancelled");
});


test("missing model or stop_reason cannot be treated as ok", () => {
  writeInputs("required fields");
  assert.equal(jsonResult(runChat([], { FAKE_MODE: "missing_model" })).status, "schema_mismatch");
  assert.equal(jsonResult(runChat([], { FAKE_MODE: "missing_stop" })).status, "schema_mismatch");
});


test("unexpected stop reasons, tool blocks and malformed code types fail closed", () => {
  writeInputs("invalid upstream contract");
  for (const FAKE_STOP of ["tool_use", "unknown"]) {
    assert.equal(jsonResult(runChat([], { FAKE_STOP })).status, "schema_mismatch");
  }
  for (const FAKE_MODE of ["tool_block", "string_status", "string_error", "array_response"]) {
    assert.equal(jsonResult(runChat([], { FAKE_MODE })).status, "schema_mismatch");
  }
});

test("CLI and API quota failures have a fixed error classification", () => {
  writeInputs("quota");
  for (const mode of ["quota", "quota_api"]) {
    const receipt = jsonResult(runChat([], { FAKE_MODE: mode }));
    assert.equal(receipt.status, "quota_error");
    assert.equal(receipt.quota_cause, "unspecified");
  }
});

test("quota diagnostics preserve allowlisted distinctions without copying native messages", () => {
  writeInputs("quota class");
  const privateSuffix = "PRIVATE_DIAGNOSTIC_SENTINEL";
  for (const [code, message, cause] of [
    [4, "Quota or balance exhausted.", "billing_or_quota_unspecified"],
    [4, "Rate limit or quota exceeded.", "unspecified"],
    [4, "This model is not available on your current Token Plan.", "model_not_in_plan"],
    [2056, "usage limit exceeded", "plan_window_exhausted"],
    [1002, "rate limit", "rate_limit"],
    [1008, "insufficient balance", "insufficient_balance_or_credit"],
  ]) {
    const body = { error: { code, message: message + " " + privateSuffix } };
    const receipt = jsonResult(runChat([], { FAKE_MODE: "quota_detail", QUOTA_DETAIL: JSON.stringify(body) }));
    assert.equal(receipt.status, "quota_error");
    assert.equal(receipt.quota_cause, cause);
    assert.equal(receipt.code, code === 4 ? null : code);
    assert.ok(!JSON.stringify(receipt).includes(privateSuffix));
  }
});

test("same native response retains only numeric failure details", () => {
  writeInputs("diagnostic probe");
  const cases = [
    [404, null, "api_error", null, false],
    [429, "43", "quota_error", 43, true],
    [503, "opaque private retry header", "api_error", null, true],
    [null, null, "api_error", null, false],
  ];
  for (const [http, retry, expected, seconds, present] of cases) {
    const response = http === null ? undefined : JSON.stringify({
      status: http, headers: { "x-secret": "private-header-marker", ...(retry === null ? {} : { "retry-after": retry }) },
      body: { error: { code: "3105", message: "private-body-marker" } },
    });
    const run = runChat([], { FAKE_MODE: "api_stderr", FAKE_NATIVE_HTTP: response });
    const result = jsonResult(run);
    assert.equal(result.status, expected);
    assert.deepEqual(result.provider_failure, {
      http_status: http ?? 200,
      provider_error_code: http === null ? 500 : 3105,
      retry_after_present: present,
      retry_after_seconds: seconds,
      retryable: http === 429 ? true : null,
    });
    assert.equal(result.native_request_budget.attempts, 1);
    assert.doesNotMatch(run.stdout + run.stderr, /private-header-marker|private-body-marker|opaque private retry header|Bearer/);
  }
});


test("managed release rejects mixed or interrupted installation before launching MMX", () => {
  const managed = path.join(root, "managed-skills");
  const marker = path.join(managed, ".gstack-cross-validation-release.json");
  const files = {
    "agy/scripts/agy_runner.py": Buffer.from("# fixture runner"),
    "mmx/scripts/mmx-chat.js": fs.readFileSync(wrapper),
    "mmx/scripts/mmx-native-budget.js": fs.readFileSync(path.join(skillRoot, "scripts/mmx-native-budget.js")),
    "mmx/scripts/mmx-message-stream.js": fs.readFileSync(path.join(skillRoot, "scripts/mmx-message-stream.js")),
    "mmx/scripts/fetch-timeout-guard.js": fs.readFileSync(path.join(skillRoot, "scripts", "fetch-timeout-guard.js")),
    "mmx/scripts/mmx-provider-slot.js": fs.readFileSync(path.join(skillRoot, "scripts", "mmx-provider-slot.js")),
    "mmx/profiles/local.json": fs.readFileSync(profile),
    "cross-validation/scripts/cross_validate.py": Buffer.from("# fixture coordinator"),
  };
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const digests = {};
  for (const name of Object.keys(files).sort()) {
    const bytes = files[name];
    const file = path.join(managed, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    digests[name] = hash(bytes);
  }
  const manifest = { format: 1, state: "active", release_id: hash(JSON.stringify(digests)), files: digests };
  const installedWrapper = path.join(managed, "mmx", "scripts", "mmx-chat.js");
  function run(extraEnv = {}) {
    fs.writeFileSync(invocationLog, "");
    return jsonResult(spawnSync(process.execPath, ["--require", fixturePreload, installedWrapper, "--prompt-file", promptPath], {
      env: { ...fixtureEnv, PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`, TMPDIR: wrapperTmp,
        TMP: wrapperTmp, TEMP: wrapperTmp, FAKE_INVOCATIONS: invocationLog, ...extraEnv },
      encoding: "utf8", timeout: 15000,
    }));
  }
  writeInputs("release fixture");
  fs.writeFileSync(marker, JSON.stringify(manifest));
  assert.equal(run().status, "ok");
  fs.writeFileSync(path.join(managed, "agy/scripts/agy_runner.py"), "# unrelated edit");
  assert.equal(run().status, "ok", "MMX startup checks its own files");
  const slotHome = path.join(root, "managed-slot-home");
  fs.mkdirSync(slotHome, { recursive: true });
  const slotEnv = { MMX_GLOBAL_SLOT: "1", HOME: slotHome, USERPROFILE: slotHome };
  assert.equal(run(slotEnv).status, "ok", "pinned slot helper remains usable");
  fs.writeFileSync(marker, JSON.stringify({ ...manifest,
    files: { ...digests, "mmx/scripts/mmx-provider-slot.js": undefined } }));
  const unpinnedSlot = run(slotEnv);
  assert.equal(unpinnedSlot.status, "install_mismatch", "enabled slot helper must be covered by the managed manifest");
  assert.equal(unpinnedSlot.cli_invoked, false);
  assert.equal(fs.readFileSync(invocationLog, "utf8"), "");
  fs.writeFileSync(marker, JSON.stringify(manifest));
  fs.writeFileSync(path.join(managed, "mmx", "profiles", "local.json"), "{}");
  const mixed = run();
  assert.equal(mixed.status, "install_mismatch");
  assert.equal(mixed.cli_invoked, false);
  assert.equal(fs.readFileSync(invocationLog, "utf8"), "");
  fs.writeFileSync(path.join(managed, "mmx", "profiles", "local.json"), files["mmx/profiles/local.json"]);
  fs.writeFileSync(marker, JSON.stringify({ ...manifest, state: "installing" }));
  assert.equal(run().status, "install_mismatch");
  assert.equal(fs.readFileSync(invocationLog, "utf8"), "");
  fs.writeFileSync(marker, JSON.stringify({ ...manifest, files: { ...digests, "mmx/scripts/fetch-timeout-guard.js": undefined } }));
  assert.equal(run().status, "install_mismatch", "the fetch guard is a required release file");
  assert.equal(fs.readFileSync(invocationLog, "utf8"), "");
  for (const name of Object.keys(files)) unlinkKnown(path.join(managed, name));
  unlinkKnown(marker);
  for (const name of ["agy/scripts", "agy", "mmx/scripts", "mmx/profiles", "mmx",
                      "cross-validation/scripts", "cross-validation"]) fs.rmdirSync(path.join(managed, name));
  fs.rmdirSync(managed);
});

// The managed root is detected from its layout, so the same rule holds on
// every platform instead of one host's absolute path.
test("a managed layout without a release marker fails closed before the CLI runs", () => {
  const managed = path.join(root, "managed-layout");
  const files = {
    "agy/scripts/agy_runner.py": Buffer.from("# fixture runner"),
    "mmx/scripts/mmx-chat.js": fs.readFileSync(wrapper),
    "mmx/scripts/mmx-native-budget.js": fs.readFileSync(path.join(skillRoot, "scripts/mmx-native-budget.js")),
    "mmx/profiles/local.json": fs.readFileSync(profile),
    "cross-validation/scripts/cross_validate.py": Buffer.from("# fixture coordinator"),
  };
  for (const [name, bytes] of Object.entries(files)) {
    const file = path.join(managed, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  fs.writeFileSync(invocationLog, "");
  const run = spawnSync(process.execPath, [path.join(managed, "mmx", "scripts", "mmx-chat.js"),
    "--prompt-file", promptPath], {
    env: { ...fixtureEnv, PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`, TMPDIR: wrapperTmp,
      TMP: wrapperTmp, TEMP: wrapperTmp, FAKE_INVOCATIONS: invocationLog },
    encoding: "utf8", timeout: 15000,
  });
  const result = jsonResult(run);
  assert.equal(result.status, "install_mismatch");
  assert.equal(result.cli_invoked, false);
  assert.equal(fs.readFileSync(invocationLog, "utf8"), "");
  for (const name of Object.keys(files)) unlinkKnown(path.join(managed, name));
  for (const name of ["agy/scripts", "agy", "mmx/scripts", "mmx/profiles", "mmx",
                      "cross-validation/scripts", "cross-validation"]) fs.rmdirSync(path.join(managed, name));
  fs.rmdirSync(managed);
});

test("a plain install without siblings and without a marker is not treated as managed", () => {
  const plain = path.join(root, "plain-layout");
  const files = {
    "mmx/scripts/mmx-chat.js": fs.readFileSync(wrapper),
    "mmx/scripts/fetch-timeout-guard.js": fs.readFileSync(path.join(skillRoot, "scripts/fetch-timeout-guard.js")),
    "mmx/scripts/mmx-native-budget.js": fs.readFileSync(path.join(skillRoot, "scripts/mmx-native-budget.js")),
    "mmx/profiles/local.json": fs.readFileSync(profile),
  };
  for (const [name, bytes] of Object.entries(files)) {
    const file = path.join(plain, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  writeInputs("plain install");
  fs.writeFileSync(invocationLog, "");
  const run = spawnSync(process.execPath, ["--require", fixturePreload, path.join(plain, "mmx", "scripts", "mmx-chat.js"),
    "--prompt-file", promptPath], {
    env: { ...fixtureEnv, PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`, TMPDIR: wrapperTmp,
      TMP: wrapperTmp, TEMP: wrapperTmp, FAKE_INVOCATIONS: invocationLog },
    encoding: "utf8", timeout: 15000,
  });
  assert.equal(jsonResult(run).status, "ok");
  assert.equal(fs.readFileSync(invocationLog, "utf8"), "text chat\n");
  for (const name of Object.keys(files)) unlinkKnown(path.join(plain, name));
  for (const name of ["mmx/scripts", "mmx/profiles", "mmx"]) fs.rmdirSync(path.join(plain, name));
  fs.rmdirSync(plain);
});

// A real npm-style package entry on every platform: POSIX uses its executable
// link and Windows uses the .cmd shim resolved by the production launcher.
function buildFakePackage() {
  const pkgBin = path.join(root, "pkg-bin");
  return budgetFixture.install(pkgBin, fakeJsPath);
}

function removeFakePackage(pkgRoot, pkgBin, entry) {
  unlinkKnown(path.join(pkgBin, "mmx"));
  unlinkKnown(path.join(pkgBin, "mmx.cmd"));
  unlinkKnown(entry);
  unlinkKnown(path.join(pkgRoot, "driver.json"));
  unlinkKnown(path.join(pkgRoot, "package.json"));
  unlinkKnown(path.join(pkgRoot, "node_modules", "undici", "package.json"));
  unlinkKnown(path.join(pkgRoot, "node_modules", "undici", "index.js"));
  for (const dir of [path.join(pkgRoot, "dist"), path.join(pkgRoot, "node_modules", "undici"),
                     path.join(pkgRoot, "node_modules"), pkgRoot, path.join(pkgBin, "node_modules"), pkgBin]) fs.rmdirSync(dir);
}

test("package entry resolution accepts linked mmx-cli entries and rejects other packages", () => {
  const { pkgRoot, pkgBin, entry } = buildFakePackage();
  try {
    if (process.platform !== "win32") assert.equal(linkedEntry(path.join(pkgBin, "mmx")), fs.realpathSync(entry));
    assert.equal(fs.realpathSync(findMmx(process.platform, pkgBin).argsPrefix[0]), fs.realpathSync(entry));
    assert.equal(mmxPackageEntry(entry)?.root, fs.realpathSync(pkgRoot));
    assert.equal(mmxPackageEntry(fakeJsPath), null);
    fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: "other-cli", bin: { mmx: "dist/mmx.cjs" } }));
    assert.equal(mmxPackageEntry(entry), null);
    fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: "mmx-cli", bin: { mmx: "dist/elsewhere.cjs" } }));
    assert.equal(mmxPackageEntry(entry), null);
  } finally {
    removeFakePackage(pkgRoot, pkgBin, entry);
  }
});

test("the mmx-cli package entry launches with the fetch guard preloaded and a normalized base URL", () => {
  const { pkgRoot, pkgBin, entry } = buildFakePackage();
  const envDumpPath = path.join(root, "env-dump.json");
  const noProxy = Object.fromEntries(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy",
                                      "ALL_PROXY", "all_proxy"].map(name => [name, undefined]));
  try {
    writeInputs("guard");
    const result = jsonResult(runChat([], {
      PATH: `${pkgBin}${path.delimiter}${process.env.PATH || ""}`,
      MINIMAX_BASE_URL: "https://api.example.com/v1/",
      FAKE_ENV_DUMP: envDumpPath,
      ...noProxy,
    }));
    assert.equal(result.status, "ok");
    assert.equal(result.fetch_timeout_guard, "preloaded");
    assert.equal(result.base_url_env, "stripped_v1");
    const dumped = JSON.parse(fs.readFileSync(envDumpPath, "utf8"));
    assert.deepEqual(dumped.argv.slice(0, 2), ["text", "chat"]);
    assert.equal(dumped.minimax_base_url, "https://api.example.com");
    assert.equal(dumped.undici_path, fs.realpathSync(path.join(pkgRoot, "node_modules", "undici", "index.js")));
    assert.equal(dumped.https_proxy_set, false);
    // The preload really ran in the CLI process, before the CLI's own code.
    assert.deepEqual(dumped.guard, { headersTimeout: 0, bodyTimeout: 0 });

    const found = findMmx(process.platform, pkgBin);
    assert.equal(cliLaunch(found, { Https_Proxy: "http://127.0.0.1:9" }, "win32").fetch_timeout_guard, "proxy_budgeted");
    assert.equal(cliLaunch(found, { Https_Proxy: "http://127.0.0.1:9", MMX_CONFIG_DIR: absentConfigDir }, "linux").fetch_timeout_guard, "preloaded");
    const noGuard = cliLaunch(found, {}, process.platform, path.join(root, "missing-fetch-timeout-guard.js"));
    assert.equal(noGuard.fetch_timeout_guard, "guard_missing");
    assert.deepEqual(noGuard.argsPrefix, [fs.realpathSync(entry)]);
    assert.equal(Object.hasOwn(noGuard.env, "MMX_CHAT_UNDICI_PATH"), false);
    // A fresh wrapper process: this one has cached the undici resolution.
    unlinkKnown(path.join(pkgRoot, "node_modules", "undici", "index.js"));
    unlinkKnown(path.join(pkgRoot, "node_modules", "undici", "package.json"));
    unlinkKnown(envDumpPath);
    const withoutUndici = jsonResult(runChat([], {
      PATH: `${pkgBin}${path.delimiter}${process.env.PATH || ""}`, FAKE_ENV_DUMP: envDumpPath, ...noProxy,
    }));
    assert.equal(withoutUndici.status, "native_budget_unavailable");
    assert.equal(fs.existsSync(envDumpPath), false);
  } finally {
    removeFakePackage(pkgRoot, pkgBin, entry);
    unlinkKnown(envDumpPath);
  }
});

test("a selected fetch guard fails before invoking the CLI if initialization throws", () => {
  const { pkgRoot, pkgBin, entry } = buildFakePackage();
  const undiciFile = path.join(pkgRoot, "node_modules", "undici", "index.js");
  const secret = "synthetic-private-dependency-detail";
  try {
    writeInputs("guard initialization must precede request");
    for (const failure of ["import", "dispatcher"]) {
      const run = runChat([], { PATH: `${pkgBin}${path.delimiter}${process.env.PATH || ""}`, FAKE_GUARD_FAILURE: failure });
      const receipt = jsonResult(run);
      assert.equal(run.status, 1);
      assert.equal(receipt.status, "guard_error");
      assert.equal(receipt.fetch_timeout_guard, "preload_failed");
      assert.equal(receipt.exit_code, 78);
      assert.equal(fs.readFileSync(invocationLog, "utf8"), "", "the CLI entry never runs");
      assert.doesNotMatch(run.stdout + run.stderr, new RegExp(secret));
      assert.deepEqual(fs.readdirSync(wrapperTmp), []);
    }
  } finally { removeFakePackage(pkgRoot, pkgBin, entry); }
});

test("fetch guard acknowledgement does not break inherited Worker preloads", () => {
  const { pkgRoot, pkgBin, entry } = buildFakePackage();
  try {
    writeInputs("worker preload");
    const result = jsonResult(runChat([], { FAKE_GUARD_WORKER: "1", PATH: `${pkgBin}${path.delimiter}${process.env.PATH || ""}` }));
    assert.equal(result.status, "ok");
    assert.notEqual(result.fetch_timeout_guard, "preload_failed");
    assert.deepEqual(fs.readdirSync(wrapperTmp), []);
  } finally { removeFakePackage(pkgRoot, pkgBin, entry); }
});

test("a blocked guard import preserves timeout without claiming initialization", () => {
  const { pkgRoot, pkgBin, entry } = buildFakePackage();
  try {
    writeInputs("blocked preload");
    const run = runChat(["--timeout", "1", "--wrap-timeout", "2"],
      { FAKE_GUARD_FAILURE: "hang", PATH: `${pkgBin}${path.delimiter}${process.env.PATH || ""}` });
    const result = jsonResult(run);
    assert.equal(run.status, 1);
    assert.equal(result.status, "timeout");
    assert.equal(result.fetch_timeout_guard, "preload_failed");
    assert.equal(fs.readFileSync(invocationLog, "utf8"), "");
    assert.deepEqual(fs.readdirSync(wrapperTmp), []);
  } finally { removeFakePackage(pkgRoot, pkgBin, entry); }
});

test("the mmx config proxy key selects a budgeted wait without disclosing the route", () => {
  const { pkgRoot, pkgBin, entry } = buildFakePackage();
  const envDumpPath = path.join(root, "env-dump.json");
  const noProxy = Object.fromEntries(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy",
                                      "ALL_PROXY", "all_proxy"].map(name => [name, undefined]));
  const configDir = path.join(root, "mmx config");
  const configFile = path.join(configDir, "config.json");
  const home = path.join(root, "home");
  const homeConfigDir = path.join(home, ".mmx");
  const homeConfigFile = path.join(homeConfigDir, "config.json");
  const run = extra => jsonResult(runChat([], {
    PATH: `${pkgBin}${path.delimiter}${process.env.PATH || ""}`, FAKE_ENV_DUMP: envDumpPath, ...noProxy, ...extra,
  }));
  try {
    writeInputs("config proxy guard");
    fs.mkdirSync(configDir);
    fs.writeFileSync(configFile, JSON.stringify({ api_key: "sk-synthetic-config-secret", proxy: "http://127.0.0.1:9" }));
    const configured = run({ MMX_CONFIG_DIR: configDir });
    assert.equal(configured.status, "ok");
    assert.equal(configured.fetch_timeout_guard, "proxy_budgeted");
    assert.deepEqual(JSON.parse(fs.readFileSync(envDumpPath, "utf8")).guard, { headersTimeout: 0, bodyTimeout: 0 });
    assert.doesNotMatch(JSON.stringify(configured), /sk-synthetic-config-secret|127\.0\.0\.1:9/);
    fs.writeFileSync(configFile, JSON.stringify({ proxy: "socks5://127.0.0.1:9" }));
    assert.equal(run({ MMX_CONFIG_DIR: configDir }).fetch_timeout_guard, "preloaded", "mmx-cli ignores a proxy that does not start with http");
    fs.writeFileSync(configFile, "{ not json");
    assert.equal(run({ MMX_CONFIG_DIR: configDir }).fetch_timeout_guard, "preloaded", "an unreadable config has no proxy");
    const found = findMmx(process.platform, pkgBin);
    fs.mkdirSync(homeConfigDir, { recursive: true });
    fs.writeFileSync(homeConfigFile, JSON.stringify({ proxy: "https://127.0.0.1:9" }));
    assert.equal(cliLaunch(found, { HOME: home }, "linux").fetch_timeout_guard, "proxy_budgeted", "<home>/.mmx when MMX_CONFIG_DIR is unset");
    assert.equal(cliLaunch(found, { HOME: home, MMX_CONFIG_DIR: absentConfigDir }, "linux").fetch_timeout_guard, "preloaded", "MMX_CONFIG_DIR wins over HOME");
    assert.equal(cliLaunch(found, { UserProfile: home }, "win32").fetch_timeout_guard, "proxy_budgeted");
    fs.writeFileSync(configFile, JSON.stringify({ proxy: "http://127.0.0.1:9" }));
    assert.equal(cliLaunch(found, { Mmx_Config_Dir: configDir, UserProfile: absentConfigDir }, "win32").fetch_timeout_guard, "proxy_budgeted");
  } finally {
    removeFakePackage(pkgRoot, pkgBin, entry);
    for (const file of [envDumpPath, configFile, homeConfigFile]) unlinkKnown(file);
    for (const dir of [configDir, homeConfigDir, home]) { try { fs.rmdirSync(dir); } catch {} }
  }
});

test("proxy variables retain the route with the validated request wait", () => {
  const { pkgRoot, pkgBin, entry } = buildFakePackage();
  const envDumpPath = path.join(root, "env-dump.json");
  try {
    writeInputs("proxy guard");
    const result = jsonResult(runChat([], {
      PATH: `${pkgBin}${path.delimiter}${process.env.PATH || ""}`,
      HTTPS_PROXY: "http://127.0.0.1:7890",
      FAKE_ENV_DUMP: envDumpPath,
    }));
    assert.equal(result.status, "ok");
    assert.equal(result.fetch_timeout_guard, "proxy_budgeted");
    const dumped = JSON.parse(fs.readFileSync(envDumpPath, "utf8"));
    assert.equal(dumped.https_proxy_set, true);
    assert.equal(dumped.undici_path, fs.realpathSync(path.join(pkgRoot, "node_modules", "undici", "index.js")));
    assert.deepEqual(dumped.request_wait, { headersTimeout: 500000, bodyTimeout: 500000 });
  } finally {
    removeFakePackage(pkgRoot, pkgBin, entry);
    unlinkKnown(envDumpPath);
  }
});

test("HTTP 404 explains the base URL suffix and reports the normalized origin without secrets", () => {
  writeInputs("404");
  const run = runChat([], {
    FAKE_MODE: "http_404",
    MINIMAX_BASE_URL: "https://user:secret@api.example.com/v1",
  });
  assert.equal(run.status, 1);
  const result = jsonResult(run);
  assert.equal(result.status, "api_error");
  assert.equal(result.http_status, 404);
  assert.match(result.hint, /\/v1/);
  assert.equal(result.base_url_env, "stripped_v1");
  assert.equal(result.base_url_env_value, "https://api.example.com");
  assert.doesNotMatch(JSON.stringify(result), /secret|token=/);
  const pathToken = jsonResult(runChat([], {
    FAKE_MODE: "http_404",
    MINIMAX_BASE_URL: "https://gw.example.test/synthetic-path-token/v1",
  }));
  assert.equal(pathToken.base_url_env, "stripped_v1");
  assert.equal(pathToken.base_url_env_value, "https://gw.example.test");
  assert.doesNotMatch(JSON.stringify(pathToken), /synthetic-path-token/);
});

test("the CLI child gets MINIMAX_BASE_URL without a trailing /v1 and the receipt records it", () => {
  writeInputs("base url");
  const envDumpPath = path.join(root, "env-dump.json");
  const cases = [
    ["https://api.example.test/v1", "https://api.example.test", "stripped_v1"],
    ["https://api.example.test/v1/", "https://api.example.test", "stripped_v1"],
    ["https://api.example.test/anthropic", "https://api.example.test/anthropic", "unchanged"],
    ["https://api.example.test/v10", "https://api.example.test/v10", "unchanged"],
    [undefined, null, "unset"],
  ];
  try {
    for (const [value, base, state] of cases) {
      unlinkKnown(envDumpPath);
      const result = jsonResult(runChat([], { FAKE_ENV_DUMP: envDumpPath, MINIMAX_BASE_URL: value }));
      assert.equal(result.status, "ok");
      assert.equal(result.base_url_env, state, String(value));
      assert.ok(["preloaded", "proxy_budgeted"].includes(result.fetch_timeout_guard));
      assert.equal(JSON.parse(fs.readFileSync(envDumpPath, "utf8")).minimax_base_url, base, String(value));
    }
  } finally {
    unlinkKnown(envDumpPath);
  }
});

test("Windows matches environment names case-insensitively and POSIX does not", () => {
  const launcher = { cmd: "mmx", argsPrefix: [], shell: false };
  const windows = cliLaunch(launcher, { minimax_base_url: "https://api.example.test/v1" }, "win32");
  assert.equal(windows.base_url_env, "stripped_v1");
  assert.deepEqual(windows.env, { minimax_base_url: "https://api.example.test" }, "the original spelling is updated in place");
  assert.equal(windows.base_url, "https://api.example.test");
  const posix = cliLaunch(launcher, { minimax_base_url: "https://api.example.test/v1" }, "linux");
  assert.equal(posix.base_url_env, "unset");
  assert.deepEqual(posix.env, { minimax_base_url: "https://api.example.test/v1" });
  assert.equal(posix.base_url, null);
});

test("a CLI network failure after 300 s points at the fetch limit", () => {
  const failure = { status: "api_error", exit_code: 6, code: 6, error: "MMX API or CLI failed." };
  assert.match(withFetchLimitHint(failure, 301400).hint, /300 s/);
  assert.match(withFetchLimitHint(failure, 905000).hint, /fetch_timeout_guard/);
  for (const [result, elapsed] of [
    [failure, 120000], [{ ...failure, exit_code: 1, code: 500 }, 301400],
    [{ status: "ok", exit_code: 0 }, 301400], [failure, undefined],
  ]) assert.equal(withFetchLimitHint(result, elapsed).hint, undefined);
  assert.equal(withFetchLimitHint({ ...failure, hint: "kept" }, 301400).hint, "kept");
  writeInputs("network");
  const quick = jsonResult(runChat([], { FAKE_MODE: "network" }));
  assert.equal(quick.status, "api_error");
  assert.equal(quick.exit_code, 6);
  assert.equal(Object.hasOwn(quick, "hint"), false, "a fast network failure gets no fetch-limit hint");
});

// Both sides of the cross-validation pair must return the same structure,
// otherwise their findings cannot be compared.
const siblingSchema = path.join(skillRoot, "..", "zcode", "references", "review-v1.schema.json");
test("the review schema matches the ZCode copy byte for byte", {
  skip: fs.existsSync(siblingSchema) ? false : "ZCode skill is not installed next to this skill",
}, () => {
  const local = fs.readFileSync(path.join(skillRoot, "references", "review-v1.schema.json"));
  assert.deepEqual(local, fs.readFileSync(siblingSchema));
});

test("opt-in provider slot is acquired and released after the CLI closes", () => {
  writeInputs("provider slot successful request");
  const home = path.join(root, "provider-slot-home");
  fs.mkdirSync(home, { recursive: true });
  const run = runChat([], { MMX_GLOBAL_SLOT: "1", HOME: home, USERPROFILE: home });
  const result = jsonResult(run);
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.equal(result.provider_slot, "acquired");
  assert.equal(typeof result.provider_slot_wait_ms, "number");
  assert.equal(fs.existsSync(path.join(home, ".zmx", "locks", "mmx", "slot-0")), false);
});

test("an unverified provider slot release reports a local recovery condition", () => {
  writeInputs("provider slot owner changed");
  const home = path.join(root, "provider-slot-changed-home");
  fs.mkdirSync(home, { recursive: true });
  const owner = path.join(home, ".zmx", "locks", "mmx", "slot-0", "owner.json");
  const run = runChat([], { HOME: home, USERPROFILE: home, MMX_GLOBAL_SLOT: "1",
    FAKE_MODE: "alter_slot_owner", FAKE_SLOT_OWNER: owner });
  const result = jsonResult(run);
  assert.equal(run.status, 1);
  assert.equal(result.status, "slot_unavailable");
  assert.equal(result.code, "MMX_SLOT_UNSAFE");
  assert.equal(result.provider_slot, "release_unverified");
  assert.equal(result.cli_invoked, true);
  assert.equal(result.exit_code, 0);
  assert.match(result.error, /before retrying/);
  assert.equal(fs.readFileSync(owner, "utf8"), "replacement owner");
});

test("opt-in slot cannot report success when the CLI leaves a same-group descendant running", {
  skip: process.platform === "win32" ? "POSIX process-group contract" : false,
}, () => {
  writeInputs("provider slot descendant cleanup");
  const home = path.join(root, "provider-slot-orphan-home");
  fs.mkdirSync(home, { recursive: true });
  unlinkKnown(childPidPath);
  try {
    const run = runChat([], { MMX_GLOBAL_SLOT: "1", HOME: home, USERPROFILE: home,
      FAKE_MODE: "orphan_child", FAKE_CHILD_PID: childPidPath });
    const result = jsonResult(run);
    assert.equal(result.status, "cleanup_error", JSON.stringify(result));
    assert.equal(run.status, 1);
    const lock = path.join(home, ".zmx", "locks", "mmx", "slot-0");
    if (result.provider_slot === "held_for_recovery") {
      assert.equal(fs.existsSync(lock), true, "an unconfirmed process group must retain the slot");
      assert.match(result.termination_warning, /could not be confirmed/);
    } else {
      const pid = Number(fs.readFileSync(childPidPath, "utf8"));
      assert.throws(() => process.kill(pid, 0), error => error.code === "ESRCH",
        "release requires the descendant to have disappeared");
      assert.equal(fs.existsSync(lock), false);
    }
  } finally {
    if (fs.existsSync(childPidPath)) {
      try { process.kill(Number(fs.readFileSync(childPidPath, "utf8")), "SIGKILL"); } catch {}
      unlinkKnown(childPidPath);
    }
  }
});
