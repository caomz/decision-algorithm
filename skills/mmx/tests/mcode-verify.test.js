"use strict";
const { cleanEnv } = require("./support/env.js");

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("mcode runs in an empty work directory outside the caller project and cleans it up", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcode-test-"));
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  const cli = path.join(root, "node_modules/@minimax-ai/code/cli.js");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "AGENTS.md"), "private project rules");
  fs.writeFileSync(path.join(project, "prompt.txt"), "synthetic prompt");
  fs.mkdirSync(path.join(home, ".minimax"), { recursive: true });
  fs.writeFileSync(path.join(home, ".minimax/config.yaml"), [
    "defaultModel: custom_provider:fixture/test",
    "custom_provider:",
    "  fixture:",
    "    options:",
    "      baseURL: https://fixture.invalid",
    "      apiKey: synthetic-key",
    "defaultModelVariant: thinking",
  ].join("\n"));
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const config = fs.realpathSync(process.argv[process.argv.indexOf("--config") + 1]);
const entries = fs.readdirSync(process.cwd());
fs.writeFileSync(path.join(process.env.HOME, "observed.json"), JSON.stringify({ cwd: process.cwd(), config, entries }));
process.stdin.resume();
process.stdout.write(JSON.stringify({ status: "succeeded", output: "ok" }));
`, { mode: 0o700 });

  const run = spawnSync(process.execPath, [require.resolve("../scripts/mcode-verify.js"), "--prompt-file", "prompt.txt"], {
    cwd: project, env: cleanEnv({ HOME: home, USERPROFILE: home, MCODE_BIN: cli }), encoding: "utf8", timeout: 15000,
  });
  assert.ifError(run.error);
  assert.equal(JSON.parse(run.stdout).status, "ok", run.stdout + run.stderr);
  const { cwd, config, entries } = JSON.parse(fs.readFileSync(path.join(home, "observed.json"), "utf8"));
  assert.ok(path.relative(fs.realpathSync(project), cwd).startsWith(".." + path.sep), cwd);
  assert.equal(cwd, path.join(path.dirname(config), "work"));
  assert.deepEqual(entries, []);
  assert.equal(fs.existsSync(cwd), false);
});
