"use strict";
require("./support/env.js");

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { main, setupMacKeychain, EventParser } = require("../scripts/zcode-chat.js");
require("./fixtures/install-budget-test.cjs");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-home-test-"));
process.env.ZCODE_DATA_BASE_DIR = root;
process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = path.join(root, "fixture.json");
const store = path.join(root, "synthetic.keychain-db");
fs.writeFileSync(store, "offline store", { flag: "wx" });
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));

async function invoke(scenario, bridge, cancel = false, parent = root) {
  const dir = fs.mkdtempSync(path.join(parent, "case-"));
  const cli = path.join(dir, "fake-zcode.cjs");
  const prompt = path.join(dir, "input.txt");
  const out = path.join(dir, "run");
  fs.writeFileSync(prompt, "synthetic");
  fs.writeFileSync(cli, `require(${JSON.stringify(require.resolve("./fixtures/fake-zcode.cjs"))}).run(${JSON.stringify(scenario)});`);
  const pending = main(["--cli-path", cli, "--prompt-file", prompt, "--output-dir", out,
    "--timeout-seconds", scenario === "hang" && !cancel ? "0.5" : "10"], { setupMacKeychain: bridge });
  if (cancel) {
    const launch = path.join(out, "launch.json");
    const ready = () => fs.existsSync(launch) && fs.existsSync(path.join(json(launch).scratch_home, "attachment-observed.json"));
    for (let i = 0; i < 500 && !ready(); i++) await delay(10);
    assert.ok(ready());
    process.emit("SIGTERM");
  }
  const receipt = await pending;
  assert.deepEqual(json(path.join(out, "receipt.json")), receipt);
  return { receipt, out };
}

async function exercise(scenario, bridge, cancel = false) {
  const { receipt, out } = await invoke(scenario, bridge, cancel);
  const home = json(path.join(out, "launch.json")).scratch_home;
  assert.equal(path.dirname(home), os.tmpdir());
  assert.match(path.basename(home), /^zcode-home-/);
  if (process.platform !== "win32") assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  assert.equal(fs.existsSync(path.join(out, "home")), false);
  assert.ok(fs.statSync(path.join(home, ".zcode/cli/config.json")).isFile());
  assert.ok(fs.statSync(path.join(home, "work/attached-material.txt")).isFile());
  assert.equal(fs.readFileSync(store, "utf8"), "offline store");
  return { receipt, link: path.join(home, "Library/Keychains/login.keychain-db") };
}

test("project evidence stays separate from the CLI cwd and attachment", async () => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(root, "project-")));
  fs.mkdirSync(path.join(project, ".git"));
  fs.writeFileSync(path.join(project, "AGENTS.md"), "private");
  const { receipt, out } = await invoke("ok", () => null, false, project);
  assert.equal(receipt.status, "ok");
  const home = json(path.join(out, "launch.json")).scratch_home;
  const { work, attachmentPath } = json(path.join(home, "attachment-observed.json"));
  for (const file of [work, attachmentPath]) {
    assert.ok(path.relative(project, fs.realpathSync(file)).startsWith(".." + path.sep));
  }
  assert.equal(fs.existsSync(path.join(out, "work")), false);
  for (let dir = fs.realpathSync(os.tmpdir()); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git")) || fs.existsSync(path.join(dir, "AGENTS.md"))) return;
    if (dir === path.dirname(dir)) break;
  }
  assert.equal(fs.existsSync(path.join(work, ".git")), false);
});

for (const kind of ["AGENTS.md", "git repository", "gitfile", "symlink"]) {
  test("scratch work blocks project discovery via " + kind, { skip: kind === "symlink" && process.platform === "win32" }, async () => {
    const project = fs.mkdtempSync(path.join(root, "project-"));
    const tmp = path.join(project, "tmp");
    fs.mkdirSync(tmp);
    if (kind === "git repository") {
      const init = spawnSync("git", ["init", "-q"], { cwd: project, encoding: "utf8" });
      assert.equal(init.status, 0, init.stderr);
    } else if (kind === "gitfile") {
      fs.writeFileSync(path.join(project, ".git"), "gitdir: ../repo/.git/worktrees/test\n");
    } else {
      fs.writeFileSync(path.join(project, "AGENTS.md"), "private");
    }
    const key = process.platform === "win32" ? "TEMP" : "TMPDIR";
    const previous = process.env[key];
    const target = kind === "symlink" ? project + "-link" : tmp;
    if (kind === "symlink") fs.symlinkSync(tmp, target);
    try {
      process.env[key] = target;
      const { receipt, out } = await invoke("ok", () => null);
      assert.equal(receipt.status, "ok");
      const work = path.join(json(path.join(out, "launch.json")).scratch_home, "work");
      assert.equal(fs.readFileSync(path.join(work, ".git"), "utf8"), "gitdir: none\n");
      if (kind === "git repository") {
        const git = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: work });
        assert.ifError(git.error);
        assert.ok(git.status > 0);
      }
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });
}

function syntheticBridge(home, _platform, _run, onLinked) {
  return setupMacKeychain(home, "darwin", () => ({ status: 0, stdout: JSON.stringify(store) }), onLinked);
}

test("scratch HOME survives a run with no auth bridge and absent reasoning metadata", async () => {
  const { receipt } = await exercise("ok", () => null);
  assert.equal(receipt.status, "ok");
  assert.equal(receipt.auth_link_removed, null);
  assert.equal(receipt.requested_reasoning_level, null);
  assert.equal(receipt.effective_reasoning_level, null);
});

for (const [scenario, status] of [["ok", "ok"], ["stderr", "cli_error"], ["hang", "timeout"], ["hang", "cancelled"]]) {
  test("only the synthetic auth link is unlinked after " + status, { skip: process.platform === "win32" }, async () => {
    const { receipt, link } = await exercise(scenario, syntheticBridge, status === "cancelled");
    assert.equal(receipt.status, status);
    assert.equal(receipt.auth_link_removed, true);
    assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined);
  });
}

test("a failed auth link identity lookup preserves the link and reports failed cleanup", { skip: process.platform === "win32" }, async t => {
  let link;
  const { receipt } = await invoke("ok", (...args) => {
    link = path.join(args[0], "Library/Keychains/login.keychain-db");
    const lstat = fs.lstatSync;
    const fault = t.mock.method(fs, "lstatSync", (file, options) => {
      if (file !== link || !options?.bigint) return lstat(file, options);
      fault.mock.restore();
      throw new Error("synthetic identity lookup failure");
    });
    return syntheticBridge(...args);
  });
  assert.equal(receipt.status, "auth_environment_error");
  assert.equal(receipt.auth_link_removed, false);
  assert.equal(receipt.cli_invoked, false);
  assert.equal(fs.readlinkSync(link), fs.realpathSync(store));
});

for (const replacement of ["regular file", "different target", "same target"]) {
  test("auth cleanup preserves a replacement " + replacement, { skip: process.platform === "win32" }, async () => {
    const { receipt, link } = await exercise("ok", (...args) => {
      const auth = syntheticBridge(...args);
      const file = path.join(args[0], "Library/Keychains/login.keychain-db");
      fs.renameSync(file, file + ".original");
      if (replacement === "regular file") fs.writeFileSync(file, "keep");
      else fs.symlinkSync(replacement === "same target" ? fs.realpathSync(store) : "elsewhere", file);
      return auth;
    });
    assert.equal(receipt.auth_link_removed, false);
    if (replacement === "regular file") assert.equal(fs.readFileSync(link, "utf8"), "keep");
    else assert.ok(fs.lstatSync(link).isSymbolicLink());
  });
}

test("reasoning levels are bound to the main request, not inferred from network or auxiliary events", () => {
  const parser = new EventParser();
  const emit = payload => parser.accept(JSON.stringify({ type: "session.updated", sessionId: "s", turnId: "t", traceId: "r", payload }));
  const start = { type: "model_request_started", querySource: "main_turn",
    modelCall: { reasoning: { requestedLevel: "max", effectiveLevel: "unknown" } } };
  emit({ ...start, querySource: "auxiliary" });
  emit({ ...start, type: "request_start" });
  assert.deepEqual(parser.reasoningLevels(), { requested_reasoning_level: null, effective_reasoning_level: null });
  emit({ ...start, messageCount: 1, iteration: 1, toolCount: 0, providerId: "fixture", modelId: "GLM-test" });
  assert.deepEqual(parser.reasoningLevels(), { requested_reasoning_level: "max", effective_reasoning_level: "unknown" });
});
