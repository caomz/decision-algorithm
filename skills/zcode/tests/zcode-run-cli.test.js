require("./support/env.js");
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

// CLI-entry behaviour: usage/help and supervisor_error diagnostics. These run
// against the real installed wrapper, so they require a repinned release.
const program = path.resolve(__dirname, "../scripts/zcode-run.js");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-run-cli-"));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

test("--help prints usage and exits 0", () => {
  const r = spawnSync(process.execPath, [program, "--help"], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^usage: node zcode-run\.js start/);
  assert.match(r.stdout, /NON-EXISTENT job directory/);
});

test("unknown action reports usage in the error field with exit 1", () => {
  const r = spawnSync(process.execPath, [program, "frobnicate", path.join(root, "unused")],
    { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 1);
  const payload = JSON.parse(r.stdout);
  assert.equal(payload.status, "supervisor_error");
  assert.equal(payload.error, "usage");
  assert.match(r.stderr, /usage/);
});

test("start refuses a pre-created job dir before touching inputs", () => {
  const job = path.join(root, "pre-existing");
  fs.mkdirSync(job);
  const r = spawnSync(process.execPath, [program, "start", job], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 1);
  const payload = JSON.parse(r.stdout);
  assert.equal(payload.status, "supervisor_error");
  assert.match(payload.error, /job dir already exists/);
  assert.match(r.stderr, /job dir already exists/);
  // The refusal must leave the caller's directory untouched: no request.json,
  // no inputs/, no launch record. Refusal is diagnostic, not a partial start.
  assert.deepEqual(fs.readdirSync(job), []);
});
