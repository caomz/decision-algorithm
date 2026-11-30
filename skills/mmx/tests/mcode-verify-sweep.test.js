"use strict";
// The start-up sweep of mcode-verify.js reclaims mcv.* temp directories only
// when the recorded pid is provably gone. A live instance's directory - and
// one whose pid exists but cannot be signalled (a protected process answers
// EPERM, or the pid is simply alive) - must survive: the directory holds the
// provider key. The run below reaches the sweep with a valid --prompt-file
// and then fails at the missing provider config, so no CLI is started and no
// network is touched.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { cleanEnv } = require("./support/env.js");
const { track, teardown } = require("./support/teardown.js");

const script = path.resolve(__dirname, "..", "scripts", "mcode-verify.js");
const base = fs.mkdtempSync(path.join(os.tmpdir(), "mcode-verify-sweep-"));
after(async () => {
  try { await teardown(); }
  finally { try { fs.rmSync(base, { recursive: true, force: true }); } catch {} }
});

function mcvDir(root, name, pid) {
  const dir = path.join(root, `mcv.${name}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "run.json"), JSON.stringify({ magic: "mcode-verify.v1", pid, startedAt: Date.now() }));
  fs.writeFileSync(path.join(dir, "runtime-config.yaml"), "synthetic\n");
  return dir;
}

test("sweep keeps live and unsignallable pids, and only reclaims a provably gone pid", async () => {
  const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"],
    { stdio: "ignore", env: cleanEnv(), windowsHide: true, shell: false });
  track(live);
  const reaped = spawn(process.execPath, ["-e", "process.exit(0)"],
    { stdio: "ignore", env: cleanEnv(), windowsHide: true, shell: false });
  // Waiting for close releases the handle: kill(pid, 0) then answers ESRCH.
  await new Promise(resolve => reaped.once("close", resolve));

  const tempRoot = path.join(base, "temp"); fs.mkdirSync(tempRoot, { recursive: true });
  const home = path.join(base, "home"); fs.mkdirSync(home, { recursive: true });
  const prompt = path.join(base, "prompt.txt"); fs.writeFileSync(prompt, "synthetic\n");
  const keepLive = mcvDir(tempRoot, "live", live.pid);
  const keepProtected = mcvDir(tempRoot, "protected", 4);   // System process: EPERM, or alive either way
  const reclaimGone = mcvDir(tempRoot, "gone", reaped.pid);
  const reclaimCorrupt = mcvDir(tempRoot, "corrupt", "not-a-pid");

  const run = spawnSync(process.execPath, [script, "--prompt-file", prompt], {
    encoding: "utf8", timeout: 60000, windowsHide: true, shell: false,
    // A private TEMP holds the sweep fixtures; a private HOME without any
    // provider config makes the run fail at config_missing after the sweep.
    env: cleanEnv({ TMPDIR: tempRoot, TMP: tempRoot, TEMP: tempRoot, HOME: home, USERPROFILE: home }),
  });
  assert.notEqual(run.status, 0, `the run must fail without a provider config: ${run.stdout}`);
  const receipt = JSON.parse(run.stdout.trim().split("\n").pop());
  assert.equal(receipt.status, "config_missing", JSON.stringify(receipt));
  assert.equal(fs.existsSync(path.join(keepLive, "run.json")), true, "a live instance's directory survives");
  assert.equal(fs.existsSync(path.join(keepProtected, "run.json")), true, "an unsignallable pid's directory survives");
  assert.equal(fs.existsSync(path.join(reclaimGone, "run.json")), false, "a provably gone pid is reclaimed");
  assert.equal(fs.existsSync(path.join(reclaimCorrupt, "run.json")), false, "a corrupt marker pid is reclaimed");
});
