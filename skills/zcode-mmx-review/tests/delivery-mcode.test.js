"use strict";

// mcode-verify.js 投递验收：它自 entry 0.3.0 起是交叉验证 MMX 一侧的默认入口。
// 以子进程运行真实 mcode-verify.js，MCODE_BIN 指向沙箱内按包路径布局的假 mcode
// （不联网）。假 mcode 把经 stdin 收到的 prompt 原字节、argv 与临时 Runtime 配置的
// 形态转储出来，与 P 做字节比较；真实包装器的回执再交给入口的 evaluateSide，证明
// 门禁面对的不是手写回执。本文件不删除任何文件；包装器自建自清的 mcv.* 临时目录按其
// 自身约定处理。

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const runner = require("../scripts/review-run.js");
const { buildPrompt } = require("../../zcode/scripts/review.js");
const { cleanEnv } = require("./support/env.js");

const wrapper = path.resolve(__dirname, "../../mmx/scripts/mcode-verify.js");
const fixtureSource = path.join(__dirname, "fixtures/native/mcode");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "zmx-delivery-c-"));
const home = path.join(root, "home");
const tmp = path.join(root, "tmp");
// 包装器只信任位于 node_modules/@minimax-ai/code/ 下的 JS 入口，假 mcode 按这个布局落位。
// POSIX 上包装器直接执行该入口文件：落位时补上指向本机 node 的 shebang 并加执行位
// （Windows 由包装器用 process.execPath 启动，Node 自己忽略 shebang 行，不受影响）。
const fakeCli = path.join(root, "pkg", "node_modules", "@minimax-ai", "code", "cli.js");
for (const dir of [path.join(home, ".minimax"), tmp, path.dirname(fakeCli)]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const fixtureText = fs.readFileSync(fixtureSource, "utf8");
const localShebang = "#!" + process.execPath;
fs.writeFileSync(fakeCli,
  fixtureText.startsWith("#!") ? fixtureText.replace(/^#![^\n]*/, localShebang) : localShebang + "\n" + fixtureText,
  { mode: 0o755 });
const dumpPath = path.join(home, "mcode-fixture-dump.json");
const behaviorPath = path.join(home, "mcode-fixture-behavior.txt");
// 合成的供应方配置：与真实文件同形，密钥是无效的固定占位值。
fs.writeFileSync(path.join(home, ".minimax", "config.yaml"), [
  "defaultModel: custom_provider:fixture-provider/DeepSeek-Flash",
  "custom_provider:",
  "  fixture-provider:",
  '    apiKey: "sk-fixture-not-a-real-key"',
  '    baseURL: "https://fixture.invalid/v1"',
  "",
].join("\n"));

// Windows 上包装器用 %USERDOMAIN%\%USERNAME% 收紧临时目录的 ACL。拿不到这两个变量
// 时无法构造 ACL，走到加固这一步的用例如实跳过，不伪装通过。
const canHarden = process.platform !== "win32" || Boolean(process.env.USERDOMAIN && process.env.USERNAME);
const hardenSkip = canHarden ? false : "USERDOMAIN/USERNAME are required to scope the temp config ACL";
const identity = process.platform === "win32" && canHarden
  ? { USERDOMAIN: process.env.USERDOMAIN, USERNAME: process.env.USERNAME } : {};

const PINNED = ["--model", "DeepSeek-Flash", "--effort", "max", "--mode", "lightweight"];

function material(text) {
  return runner.materialFrom({ facts: [{ id: "F1", text }, { id: "F2", text: "第二项事实 🌟 with \"quotes\" and \\ backslash" }] });
}
const promptOf = text => buildPrompt(material(text), "review", ["F1", "F2"]);

function runWrapper(name, extraArgv, behavior = "ok") {
  fs.writeFileSync(behaviorPath, behavior + "\n");
  const promptPath = path.join(root, `${name}-prompt.txt`);
  const prompt = promptOf(`mcode delivery check ${name} 中文 🌟\n\tsecond line`);
  fs.writeFileSync(promptPath, Buffer.from(prompt, "utf8"));
  const wrapperArgv = ["--prompt-file", promptPath, ...extraArgv];
  const result = spawnSync(process.execPath, [wrapper, ...wrapperArgv], {
    encoding: "utf8", timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, shell: false,
    env: cleanEnv({ HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, MCODE_BIN: fakeCli, ...identity }),
  });
  const receipt = JSON.parse(result.stdout.trim().split("\n").pop());
  const dump = fs.existsSync(dumpPath) ? JSON.parse(fs.readFileSync(dumpPath, "utf8")) : null;
  return { result, receipt, dump, wrapperArgv, prompt, promptBytes: Buffer.from(prompt, "utf8") };
}

// 把真实包装器的回执交给门禁。observed 记录的是真正到达 mcode 的字节（假 mcode 的
// stdin 转储），expected 是本次本应送达的 P 与参数。
function adjudicate({ receipt, dump, wrapperArgv, promptBytes }) {
  return runner.evaluateSide("mmx", {
    execution: { state: "completed", exit_code: 0, signal: null },
    stdoutBytes: Buffer.from(JSON.stringify(receipt) + "\n"),
    observed: { side: "mmx", argv: wrapperArgv, prompt_file_b64: Buffer.from(dump.stdin, "utf8").toString("base64") },
    expected: { ids: ["F1", "F2"], promptBytes, argv: wrapperArgv },
  });
}

test("P reaches mcode byte for byte over stdin, in lightweight mode, with the pinned model", { skip: hardenSkip }, () => {
  const run = runWrapper("small", [...PINNED, "--timeout", "30"]);
  assert.equal(run.receipt.status, "ok", JSON.stringify(run.receipt));
  assert.equal(run.dump.stdin, run.prompt, "stdin must equal P byte for byte");
  const argv = run.dump.argv;
  assert.equal(argv[0], "exec");
  // prompt 只走 stdin：argv 的任何一项都不含材料正文。
  assert.equal(argv.some(item => item.includes("mcode delivery check")), false);
  assert.equal(argv[argv.indexOf("--mode") + 1], "lightweight");
  assert.equal(argv[argv.indexOf("--model") + 1], "custom_provider:fixture-provider/DeepSeek-Flash");
  assert.equal(argv[argv.indexOf("--effort") + 1], "max");
  assert.equal(argv.includes("--permission"), false, "lightweight has no tools to authorise");
  assert.equal(argv.includes("--input"), true);
  assert.equal(argv[argv.indexOf("--input") + 1], "-");
});

test("the wrapper's own receipt is an eligible secondary vote for the cross-validation gate", { skip: hardenSkip }, () => {
  const run = runWrapper("gate", [...PINNED, "--timeout", "30"]);
  assert.equal(run.receipt.status, "ok", JSON.stringify(run.receipt));
  assert.equal(run.receipt.cli_invoked, true);
  assert.equal(run.receipt.exit_code, 0);
  assert.equal(run.receipt.complete, true);
  assert.equal(run.receipt.truncated, false);
  assert.equal(run.receipt.model, "fixture-provider/DeepSeek-Flash");
  assert.equal(run.receipt.requested_model, "custom_provider:fixture-provider/DeepSeek-Flash");
  assert.equal(run.receipt.model_identity_source, "runtime.session_model");
  assert.equal(run.receipt.stop_reason, "run_succeeded");
  assert.equal(run.receipt.context_mode, "lightweight");
  assert.equal(run.receipt.wrapper_version, "1.2.1");
  const side = adjudicate(run);
  assert.equal(side.eligible, true, side.reason);
  assert.equal(side.gate, "PASS");
  assert.equal(side.model_family, "deepseek");
  assert.equal(side.material_bound, true);
});

test("the temporary Runtime config carried the requested model and the fixture key, and is gone afterwards", { skip: hardenSkip }, () => {
  const run = runWrapper("config", [...PINNED, "--timeout", "30"]);
  assert.equal(run.receipt.status, "ok", JSON.stringify(run.receipt));
  assert.equal(run.dump.config_default_model, "custom_provider:fixture-provider/DeepSeek-Flash");
  assert.equal(run.dump.config_carries_fixture_key, true);
  assert.equal(run.dump.config_lists_effort_levels, true);
  const dir = path.dirname(run.dump.config_path);
  assert.equal(path.dirname(dir), path.resolve(tmp), "the config lives in the wrapper's own mcv.* directory under TMP");
  assert.match(path.basename(dir), /^mcv\./);
  assert.equal(fs.existsSync(dir), false, "the plaintext-key directory must not outlive the run");
});

test("standard mode keeps --permission off and the gate refuses its receipt", { skip: hardenSkip }, () => {
  const run = runWrapper("standard", ["--model", "DeepSeek-Flash", "--mode", "standard", "--timeout", "30"]);
  assert.equal(run.receipt.status, "ok", JSON.stringify(run.receipt));
  assert.equal(run.receipt.context_mode, "standard");
  assert.equal(run.dump.argv[run.dump.argv.indexOf("--permission") + 1], "off");
  const side = adjudicate(run);
  assert.equal(side.eligible, false, "a tool-capable run is not bound to the reviewed material");
  assert.equal(side.reason, "receipt:context_mode");
});

test("a runtime that reports no session model leaves the identity unverified", { skip: hardenSkip }, () => {
  const run = runWrapper("no-model", [...PINNED, "--timeout", "30"], "no-model");
  assert.equal(run.receipt.status, "ok", JSON.stringify(run.receipt));
  assert.equal(run.receipt.model_identity_source, "requested_model");
  assert.equal(run.receipt.model, "custom_provider:fixture-provider/DeepSeek-Flash");
  const side = adjudicate(run);
  assert.equal(side.eligible, false);
  assert.equal(side.reason, "receipt:model_identity_source");
});

test("a CLI without --mode support is reported as mode_unsupported", { skip: hardenSkip }, () => {
  const run = runWrapper("old-cli", [...PINNED, "--timeout", "30"], "mode-unsupported");
  assert.equal(run.receipt.status, "mode_unsupported", JSON.stringify(run.receipt));
  assert.equal(run.result.status, 1);
  assert.match(run.receipt.error, /0\.6\.4/);
});

test("a non-zero CLI exit without a result is never an ok receipt", { skip: hardenSkip }, () => {
  const run = runWrapper("crash", [...PINNED, "--timeout", "30"], "exit-nonzero");
  assert.notEqual(run.receipt.status, "ok");
  assert.equal(run.result.status, 1);
});

test("a quota-limited upstream is quota_error, not api_error", { skip: hardenSkip }, () => {
  const run = runWrapper("quota", [...PINNED, "--timeout", "30"], "quota");
  assert.equal(run.receipt.status, "quota_error", JSON.stringify(run.receipt));
  assert.equal(run.receipt.exit_code, 4);
  assert.equal(run.receipt.upstream_status, "failed");
  assert.match(run.receipt.error, /用量上限/);
});

test("--mode bogus is refused before any config is read or CLI started", () => {
  fs.writeFileSync(behaviorPath, "ok\n");
  const promptPath = path.join(root, "bogus-prompt.txt");
  fs.writeFileSync(promptPath, "synthetic\n");
  const result = spawnSync(process.execPath, [wrapper, "--prompt-file", promptPath, "--mode", "bogus"], {
    encoding: "utf8", timeout: 60000, windowsHide: true, shell: false,
    env: cleanEnv({ HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, MCODE_BIN: fakeCli, ...identity }),
  });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).status, "usage_error");
  assert.equal(fs.readdirSync(tmp).length, 0, "no temp directory is created before argument validation");
});
