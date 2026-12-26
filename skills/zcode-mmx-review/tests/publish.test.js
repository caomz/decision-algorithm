"use strict";
// Offline tests for scripts/publish.js and the publisher's side of
// scripts/release-lease.js. Every root, contract and repository is temporary.
const { cleanEnv } = require("./support/env.js");
const { track, teardown } = require("./support/teardown.js");

const { test, describe, before, after } = require("node:test");
after(() => teardown());
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const SKILLS = path.resolve(__dirname, "../..");
const NAMES = ["mmx", "zcode", "zcode-mmx-review"];
const CONTRACT = ["zcode-mmx-review.md", "provider-agent-review.md"];
const EXTRA = "cross-validation/SKILL.md";
const JOINT = ".gstack-cross-validation-release.json";
const publisher = path.join(SKILLS, "zcode-mmx-review/scripts/publish.js");
const lease = path.join(SKILLS, "zcode-mmx-review/scripts/release-lease.js");
const FAST = { drainSeconds: 1, settleSeconds: 0.2, pollSeconds: 0.05 };
const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "publish-")));
const asRoot = process.getuid?.() === 0;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = file => sha256(fs.readFileSync(file));
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
let count = 0;

function node(args, options = {}) {
  return spawnSync(process.execPath, args, { env: cleanEnv(), encoding: "utf8", timeout: 60000, ...options });
}
function main(args, timing = FAST) {
  return ["-e", `require(${JSON.stringify(publisher)}).main(process.argv.slice(1), { timing: ${JSON.stringify(timing)} }).then(code => { process.exitCode = code; });`, "--", ...args];
}
function run(args, timing) {
  const child = node(main(args, timing));
  return { ...child, report: child.stdout ? JSON.parse(child.stdout) : null };
}
function start(args, timing) {
  const child = track(spawn(process.execPath, main(args, timing), { env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] }));
  const state = { child, out: "", err: "" };
  child.stdout.on("data", data => { state.out += data; });
  child.stderr.on("data", data => { state.err += data; });
  state.closed = once(child, "close").then(([code]) => ({ status: code, report: state.out ? JSON.parse(state.out) : null, stderr: state.err }));
  state.logged = async text => {
    for (let i = 0; i < 600 && !state.err.includes(text); i++) await delay(25);
    assert.ok(state.err.includes(text), state.err + state.out);
  };
  return state;
}

// Every file below a directory, with its content and exact mode.
function tree(directory) {
  const found = {};
  const visit = (at, name) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const file = path.join(at, entry.name), relative = name ? name + "/" + entry.name : entry.name;
      if (relative === ".zmx-release") continue;
      if (entry.isDirectory()) visit(file, relative);
      else found[relative] = entry.isSymbolicLink() ? "link " + fs.readlinkSync(file) : digest(file) + " " + (fs.statSync(file).mode & 0o777).toString(8);
    }
  };
  visit(directory, "");
  return found;
}

let repo;
const commits = {};
function git(...args) {
  const result = spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { env: cleanEnv({ GIT_CONFIG_NOSYSTEM: "1" }), encoding: "utf8", timeout: 60000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function commit(name, edit) {
  edit(path.join(repo, "skills"));
  git("add", "-A");
  git("commit", "-q", "-m", name);
  commits[name] = git("rev-parse", "HEAD");
}
const append = (file, text) => fs.appendFileSync(file, text);

before(() => {
  repo = path.join(scratch, "repo");
  fs.mkdirSync(path.join(repo, "skills"), { recursive: true });
  git("init", "-q");
  commit("installed", skills => {
    for (const name of NAMES) fs.cpSync(path.join(SKILLS, name), path.join(skills, name), { recursive: true, filter: file => path.basename(file) !== ".DS_Store" });
  });
  commit("next", skills => {
    for (const name of CONTRACT) fs.writeFileSync(path.join(skills, "zcode-mmx-review", name), "# next contract " + name + "\n");
    append(path.join(skills, "mmx/SKILL.md"), "\nnext release\n");
    fs.mkdirSync(path.join(skills, "mmx/scripts/added"));
    fs.writeFileSync(path.join(skills, "mmx/scripts/added/tool.js"), "\"use strict\";\n", { mode: 0o755 });
    append(path.join(skills, "zcode/SKILL.md"), "\nnext release\n");
    assert.equal(node([path.join(skills, "zcode/scripts/repin-release.js")]).status, 0);
  });
  commit("dropped", skills => fs.unlinkSync(path.join(skills, "mmx/README.md")));
  git("reset", "-q", "--hard", commits.next);
  commit("broken", skills => append(path.join(skills, "zcode/SKILL.md"), "\nnot in the zcode manifest\n"));
});

// Two installed roots as on a real host: B reaches agy and cross-validation
// through links to A, and the live contract differs from both mirrors.
function world() {
  const base = path.join(scratch, "world-" + count++);
  const box = { base, A: path.join(base, "A"), B: path.join(base, "B"), docs: path.join(base, "docs"), stage: path.join(base, "stage"), backup: path.join(base, "backup") };
  fs.mkdirSync(box.docs, { recursive: true });
  for (const name of CONTRACT) fs.writeFileSync(path.join(box.docs, name), "# live contract " + name + "\n");
  fs.writeFileSync(path.join(box.docs, "unrelated.md"), "not managed\n");
  for (const root of [box.A, box.B]) {
    fs.mkdirSync(path.join(root, ".zmx-release"), { recursive: true });
    fs.chmodSync(path.join(root, ".zmx-release"), 0o700);
    for (const name of NAMES) fs.cpSync(path.join(SKILLS, name), path.join(root, name), { recursive: true, filter: file => path.basename(file) !== ".DS_Store" });
    fs.chmodSync(path.join(root, "zcode/SKILL.md"), 0o600);
    fs.writeFileSync(path.join(root, "zcode/.DS_Store"), "host metadata");
  }
  for (const [name, text] of [["agy/SKILL.md", "# agy\n"], [EXTRA, "# joint\n"], ["cross-validation/scripts/cross_validate.py", "pass\n"]]) {
    fs.mkdirSync(path.dirname(path.join(box.A, name)), { recursive: true });
    fs.writeFileSync(path.join(box.A, name), text);
  }
  for (const name of ["agy", "cross-validation"]) fs.symlinkSync(path.join(box.A, name), path.join(box.B, name));
  for (const root of [box.A, box.B]) assert.equal(node([path.join(root, "mmx/scripts/repin-release.js"), "--root", root]).status, 0);
  box.extra = path.join(base, "extra.md");
  fs.writeFileSync(box.extra, "# joint, next release\n");
  box.replaces = [...CONTRACT.map(name => [name, path.join(box.docs, name)]), [EXTRA, path.join(box.A, EXTRA)]]
    .flatMap(([name, file]) => ["--replaces", name + "=" + digest(file)]);
  box.stageArgs = (commitName = "next", more = box.replaces) => ["stage", "--out", box.stage, "--root", box.A, "--root", box.B, "--contract-dir", box.docs,
    "--repo", repo, "--commit", commits[commitName], "--extra", EXTRA + "=" + box.extra, ...more];
  box.publishArgs = (backup = box.backup) => ["publish", "--stage", box.stage, "--backup", backup, "--apply"];
  box.rollbackArgs = ["rollback", "--backup", box.backup, "--apply"];
  box.trees = () => ({ A: tree(box.A), B: tree(box.B), docs: tree(box.docs) });
  box.pending = () => [box.A, box.B].filter(root => fs.existsSync(path.join(root, ".zmx-release/pending.json")));
  box.temporary = () => [box.docs, path.join(box.A, ".zmx-release"), path.join(box.B, ".zmx-release")].flatMap(at => fs.readdirSync(at)).filter(name => /^\.tmp-|^takeover-/.test(name));
  return box;
}
function staged(commitName) {
  const box = world();
  const result = run(box.stageArgs(commitName));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return box;
}
function refused(result, reason) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.report.status, "refused");
  assert.equal(result.report.reason, reason, result.stdout);
  return result.report.detail;
}

// A process that holds a lease of a root until it is stopped.
async function reader(root) {
  const child = track(spawn(process.execPath, ["-e", "require(process.argv[1]).acquire(process.argv[2]); process.stdout.write('ready'); setInterval(() => {}, 1000); process.on('SIGTERM', () => process.exit(0));", lease, root],
    { env: cleanEnv(), stdio: ["ignore", "pipe", "ignore"] }));
  await once(child.stdout, "data");
  return child;
}
const acquire = root => node(["-e", "try { require(process.argv[1]).acquire(process.argv[2]); } catch (error) { console.log(error.reason); }", lease, root]).stdout.trim();
// The install check of the real wrapper, which stops at the missing prompt when the check passes.
const mmxStatus = root => JSON.parse(node([path.join(root, "mmx/scripts/mmx-chat.js"), "--prompt-file", path.join(root, "absent.txt")]).stdout).status;

// Run a command with one fs function wrapped, to place another process's step
// between two steps of the publisher.
let hooks = 0;
function hooked(args, name, wrap) {
  const file = path.join(scratch, `hook-${hooks++}.cjs`);
  fs.writeFileSync(file, `const fs = require("node:fs"), native = fs.${name}, write = fs.writeFileSync;\nlet done = false;\n` +
    `const once = step => { if (!done) { done = true; step(); } };\nfs.${name} = ${wrap};\n`);
  const child = node(["--require", file, ...main(args)]);
  return { ...child, report: JSON.parse(child.stdout) };
}

describe("readers", { skip: process.platform === "win32" && "release leases need POSIX" }, () => {
  const uuid = "00000000-0000-4000-8000-000000000000";
  const stampOf = pid => spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", env: { LC_ALL: "C" } }).stdout.trim();
  const root = path.join(scratch, "readers"), state = path.join(root, ".zmx-release");
  const add = (pid, text) => { const name = `reader-${pid}-${uuid}`; fs.writeFileSync(path.join(state, name), text, { mode: 0o600 }); return name; };
  const list = () => require(lease).liveReaders(root);
  const only = (pid, text) => { const name = add(pid, text); try { return list().map(entry => entry.state); } finally { fs.unlinkSync(path.join(state, name)); } };
  before(() => { fs.mkdirSync(state, { recursive: true }); fs.chmodSync(state, 0o700); });

  test("only a proven exit clears a reader", () => {
    const dead = spawnSync(process.execPath, ["-e", ""], { env: cleanEnv() }).pid;
    const shifted = seconds => new Date(Date.parse(stampOf(process.pid)) + seconds * 1000).toString();
    assert.deepEqual(only(process.pid, stampOf(process.pid) + "\n"), ["live"]);
    assert.deepEqual(only(process.pid, shifted(1)), ["live"], "a start time may be off by a second");
    assert.deepEqual(only(dead, stampOf(process.pid)), [], "ESRCH");
    assert.deepEqual(only(process.pid, shifted(-3600)), [], "the pid now belongs to a later process");
    assert.deepEqual(only(process.pid, ""), ["unknown"], "a lease that is just being written");
    assert.deepEqual(only(process.pid, "not a date"), ["unknown"]);
    assert.deepEqual(only(1, stampOf(1)), ["live"], "a process of another user exists");
    fs.writeFileSync(path.join(state, "reader-x"), "");
    assert.deepEqual(list(), [{ name: "reader-x", state: "unknown" }]);
    fs.unlinkSync(path.join(state, "reader-x"));
    for (const name of ["last.json", "release.json", "pending.json"]) fs.writeFileSync(path.join(state, name), "{}");
    assert.deepEqual(list(), [], "only leases are readers");
  });

  test("a lease that cannot be read counts as a live reader", { skip: asRoot && "root reads everything" }, () => {
    const dead = spawnSync(process.execPath, ["-e", ""], { env: cleanEnv() }).pid;
    const file = path.join(state, add(dead, stampOf(process.pid)));
    fs.chmodSync(file, 0o000);
    assert.deepEqual(list().map(entry => entry.state), ["unknown"]);
    fs.unlinkSync(file);
  });

  test("a ps that cannot run leaves readers in doubt and stops a publisher before it closes admission", () => {
    const hook = path.join(scratch, "no-ps.cjs");
    fs.writeFileSync(hook, "const cp = require('node:child_process'), run = cp.spawnSync;\n" +
      "cp.spawnSync = (file, ...rest) => file === '/bin/ps' ? { status: null, stdout: null, error: Object.assign(new Error('EAGAIN'), { code: 'EAGAIN' }) } : run(file, ...rest);\n");
    const name = add(process.pid, stampOf(process.pid));
    const seen = node(["--require", hook, "-e", "console.log(JSON.stringify(require(process.argv[1]).liveReaders(process.argv[2])))", lease, root]);
    fs.unlinkSync(path.join(state, name));
    assert.deepEqual(JSON.parse(seen.stdout), [{ name, state: "unknown" }]);
    const box = staged(), untouched = box.trees();
    const child = node(["--require", hook, ...main(box.publishArgs())]);
    refused({ ...child, report: JSON.parse(child.stdout) }, "self_start_unavailable");
    assert.deepEqual([box.trees(), box.pending(), fs.existsSync(box.backup)], [untouched, [], false]);
  });

  test("a process limit of one stops a publisher the same way", { skip: process.platform !== "darwin" && "a thread counts as a process elsewhere" }, () => {
    const box = staged();
    const child = spawnSync("/bin/bash", ["-c", "ulimit -u 1; exec \"$@\"", "bash", process.execPath, ...main(box.publishArgs())], { env: cleanEnv(), encoding: "utf8", timeout: 60000 });
    refused({ ...child, report: JSON.parse(child.stdout) }, "self_start_unavailable");
    assert.deepEqual(box.pending(), []);
  });
});

describe("publisher", { skip: process.platform === "win32" && "releases are published on macOS and Linux only" }, () => {
  test("a release reaches both roots and the contract, and a rollback returns every byte and mode", () => {
    const box = staged(), old = box.trees();
    assert.notEqual(old.docs[CONTRACT[0]], old.A["zcode-mmx-review/" + CONTRACT[0]], "the live contract starts out different");
    const rehearsal = run(box.publishArgs().slice(0, -1));
    assert.equal(rehearsal.status, 0, rehearsal.stdout);
    assert.equal(rehearsal.report.status, "rehearsed");
    assert.deepEqual([box.trees(), box.pending(), fs.existsSync(box.backup)], [old, [], false], "a rehearsal writes nothing");
    const changed = [JOINT, "mmx/SKILL.md", "zcode-mmx-review/provider-agent-review.md", "zcode-mmx-review/zcode-mmx-review.md", "zcode/.zcode-release.json", "zcode/SKILL.md"];
    assert.deepEqual(rehearsal.report.targets.map(({ path: at, changed: names, added }) => [at, names, added]), [
      [box.A, [JOINT, EXTRA, ...changed.slice(1)], ["mmx/scripts/added/tool.js"]],
      [box.B, changed, ["mmx/scripts/added/tool.js"]],
      [box.docs, [...CONTRACT].sort(), []]]);

    const done = run(box.publishArgs());
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.equal(done.report.status, "published");
    for (const root of [box.A, box.B]) {
      for (const name of CONTRACT) {
        assert.equal(fs.readFileSync(path.join(root, "zcode-mmx-review", name), "utf8"), "# next contract " + name + "\n");
        assert.equal(digest(path.join(root, "zcode-mmx-review", name)), digest(path.join(box.docs, name)), "mirror and contract");
      }
      assert.equal(json(path.join(root, JOINT)).files[EXTRA], digest(box.extra));
      assert.equal(mmxStatus(root), "usage_error", "the wrapper accepts the new joint marker and only misses the prompt");
      assert.equal(fs.statSync(path.join(root, "mmx/scripts/added/tool.js")).mode & 0o777, 0o755);
      assert.equal(fs.statSync(path.join(root, "zcode/SKILL.md")).mode & 0o777, 0o600, "a release keeps the host's mode");
      const mark = json(path.join(root, ".zmx-release/release.json"));
      assert.deepEqual([mark.action, mark.release_id], ["publish", done.report.release_id]);
    }
    assert.equal(fs.readFileSync(path.join(box.docs, "unrelated.md"), "utf8"), "not managed\n");
    assert.deepEqual([box.pending(), box.temporary()], [[], []]);
    const published = box.trees();
    assert.equal(run(box.publishArgs(box.backup + "-2")).report.status, "already_published");
    assert.deepEqual(box.trees(), published);

    const back = run(box.rollbackArgs);
    assert.equal(back.status, 0, back.stdout + back.stderr);
    assert.deepEqual(box.trees(), old, "each target holds its own earlier state again, so the roots and the contract differ as before");
    for (const root of [box.A, box.B]) {
      assert.equal(json(path.join(root, ".zmx-release/release.json")).action, "rollback");
      assert.equal(mmxStatus(root), "usage_error");
      const aside = fs.readdirSync(path.join(root, ".zmx-release")).filter(name => name.startsWith("set-aside-"));
      assert.equal(fs.readFileSync(path.join(root, ".zmx-release", aside[0], "mmx/scripts/added/tool.js"), "utf8"), "\"use strict\";\n");
    }
    assert.deepEqual([box.pending(), box.temporary()], [[], []]);
  });

  test("a running review is waited for", { timeout: 60000 }, async () => {
    const box = staged(), child = await reader(box.B);
    const publishing = start(box.publishArgs(), { ...FAST, drainSeconds: 30 });
    await publishing.logged("waiting for 1 review process(es)");
    assert.equal(box.pending().length, 2, "admission closes before the wait");
    assert.equal(acquire(box.A), "release_in_progress");
    child.kill("SIGTERM");
    assert.equal((await publishing.closed).status, 0, publishing.err);
  });

  test("a review that outlasts the wait stops the release before anything is replaced", { timeout: 60000 }, async () => {
    const box = staged(), untouched = box.trees(), child = await reader(box.A);
    const [found] = refused(run(box.publishArgs()), "drain_timeout");
    assert.deepEqual([found.root, found.state, found.name.startsWith(`reader-${child.pid}-`)], [box.A, "live", true]);
    assert.deepEqual([box.trees(), box.pending(), box.temporary()], [untouched, [], []]);
    child.kill("SIGTERM");
    await once(child, "close");
    assert.equal(acquire(box.A), "", "admission is open again");
  });

  test("a change made during the wait stops the release and reopens admission", { timeout: 60000 }, async () => {
    const box = staged(), child = await reader(box.B), file = path.join(box.B, "zcode/scripts/review.js");
    const publishing = start(box.publishArgs(), { ...FAST, drainSeconds: 30 });
    await publishing.logged("waiting for");
    append(file, "\n");
    const left = box.trees();
    child.kill("SIGTERM");
    assert.deepEqual(refused(await publishing.closed, "target_changed"), [file]);
    assert.deepEqual([box.trees(), box.pending()], [left, []]);
  });

  test("a signal while waiting reopens admission", { timeout: 60000 }, async () => {
    const box = staged(), untouched = box.trees(), child = await reader(box.A);
    const publishing = start(box.publishArgs(), { ...FAST, drainSeconds: 30 });
    await publishing.logged("waiting for");
    publishing.child.kill("SIGTERM");
    refused(await publishing.closed, "interrupted");
    assert.deepEqual([box.trees(), box.pending()], [untouched, []]);
    child.kill("SIGTERM");
  });

  test("a terminal that goes away does not stop a release halfway", { timeout: 60000 }, async () => {
    const box = staged(), child = await reader(box.B);
    const publishing = start(box.publishArgs(), { ...FAST, drainSeconds: 30 });
    await publishing.logged("waiting for");
    publishing.child.stdout.destroy();
    publishing.child.stderr.destroy();
    child.kill("SIGTERM");
    assert.equal((await publishing.closed).status, 0);
    assert.deepEqual([box.pending(), json(path.join(box.B, ".zmx-release/release.json")).action], [[], "publish"]);
  });

  test("a failure in the middle keeps admission closed until the printed rollback has run", { skip: asRoot && "root ignores directory modes" }, () => {
    const box = staged(), old = box.trees(), blocked = path.join(box.B, "zcode");
    fs.chmodSync(blocked, 0o500);
    const failed = run(box.publishArgs());
    fs.chmodSync(blocked, 0o755);
    assert.equal(failed.status, 1);
    assert.deepEqual([failed.report.status, failed.report.admission], ["failed", "closed"]);
    const command = `node '${publisher}' rollback --backup '${box.backup}' --apply`;
    assert.equal(failed.report.rollback, command);
    assert.ok(failed.stderr.includes(command));
    assert.notDeepEqual(box.trees().A, old.A, "the first root was already replaced");
    assert.deepEqual(box.trees().docs, old.docs, "the contract waits for both roots");
    assert.deepEqual([box.pending(), box.temporary()], [[box.A, box.B], []]);
    for (const root of [box.A, box.B]) assert.equal(acquire(root), "release_in_progress");
    assert.equal(refused(run(box.publishArgs(box.backup + "-2")), "release_in_progress").rollback, command);

    const back = run(box.rollbackArgs);
    assert.equal(back.status, 0, back.stdout + back.stderr);
    assert.deepEqual([box.trees(), box.pending(), box.temporary()], [old, [], []]);
    assert.equal(acquire(box.B), "");
  });

  test("a release that fails its own checks stays closed and leaves the contract alone", () => {
    const box = staged("broken"), old = box.trees();
    const failed = run(box.publishArgs());
    assert.deepEqual([failed.status, failed.report.status, failed.report.reason, failed.report.detail.root], [1, "failed", "verification_failed", box.A]);
    assert.match(failed.report.detail.doctor, /zcode_install_mismatch/);
    assert.deepEqual([box.trees().docs, box.pending()], [old.docs, [box.A, box.B]]);
    assert.equal(run(box.rollbackArgs).status, 0);
    assert.deepEqual([box.trees(), box.pending()], [old, []]);
  });

  test("of two publishers one wins and the other changes nothing", { timeout: 60000 }, async () => {
    const box = staged(), slow = { ...FAST, settleSeconds: 1.5 };
    const both = [start(box.publishArgs(box.backup + "-1"), slow), start(box.publishArgs(box.backup + "-2"), slow)];
    const results = await Promise.all(both.map(one => one.closed));
    assert.deepEqual(results.map(result => result.report.status).sort(), ["published", "refused"]);
    assert.equal(results.find(result => result.status === 1).report.reason, "release_in_progress");
    assert.deepEqual([box.pending(), box.temporary()], [[], []]);
    assert.equal(digest(path.join(box.A, "mmx/SKILL.md")), digest(path.join(box.B, "mmx/SKILL.md")));
  });

  test("what a killed publisher left behind is taken over by one rollback of the same release only", { timeout: 60000 }, async () => {
    const box = staged(), old = box.trees(), slow = { ...FAST, settleSeconds: 1.5 };
    const killed = start(box.publishArgs(), { ...FAST, settleSeconds: 60 });
    await killed.logged("admission stays closed");
    killed.child.kill("SIGKILL");
    await killed.closed;
    const file = path.join(box.A, ".zmx-release/pending.json"), left = json(file);
    assert.equal(box.pending().length, 2);
    assert.equal(refused(run(box.publishArgs(box.backup + "-2")), "release_in_progress").rollback, `node '${publisher}' rollback --backup '${box.backup}' --apply`);
    const running = spawnSync("/bin/ps", ["-p", String(process.pid), "-o", "lstart="], { encoding: "utf8", env: { LC_ALL: "C" } }).stdout.trim();
    for (const [name, text] of [["another release", JSON.stringify({ ...left, release_id: "0".repeat(64) })], ["not JSON", "{"],
      ["a publisher that still runs", JSON.stringify({ ...left, pid: process.pid, process_start: running })], ["no nonce", JSON.stringify({ ...left, nonce: "../x" })]]) {
      fs.writeFileSync(file, text);
      assert.equal(refused(run(box.rollbackArgs), "release_in_progress").root, box.A, name);
      assert.equal(fs.readFileSync(file, "utf8"), text, name);
    }
    fs.writeFileSync(file, JSON.stringify(left));
    const results = await Promise.all([start(box.rollbackArgs, slow), start(box.rollbackArgs, slow)].map(one => one.closed));
    assert.deepEqual(results.map(result => result.report.status).sort(), ["refused", "rolled_back"]);
    assert.deepEqual([box.trees(), box.pending(), box.temporary()], [old, [], []]);
  });

  test("a publisher that loses the race for admission changes nothing", () => {
    const box = staged(), untouched = box.trees();
    const lost = hooked(box.publishArgs(), "writeFileSync",
      `(file, ...rest) => { if (String(file).endsWith("B/.zmx-release/pending.json")) once(() => write(file, "{}")); return native(file, ...rest); }`);
    assert.equal(refused(lost, "release_in_progress").root, box.B);
    assert.deepEqual([box.trees(), box.pending()], [untouched, [box.B]], "the root it had closed is open again, the winner's file stays");
  });

  test("admission that cannot be closed or reopened cleanly is reported", () => {
    const box = staged(), untouched = box.trees();
    const full = hooked(box.publishArgs(), "writeFileSync",
      `(file, ...rest) => { if (String(file).endsWith("B/.zmx-release/pending.json")) { native(file, "", rest[1]); throw Object.assign(new Error("no space left"), { code: "ENOSPC" }); } return native(file, ...rest); }`);
    refused(full, "io_error");
    assert.deepEqual([box.trees(), box.pending()], [untouched, []]);
    const stuck = hooked(box.publishArgs(box.backup + "-2"), "unlinkSync",
      `file => { if (String(file).endsWith("B/.zmx-release/pending.json")) throw Object.assign(new Error("input/output error"), { code: "EIO" }); return native(file); }`);
    assert.deepEqual([stuck.status, stuck.report.reason, stuck.report.admission, stuck.report.roots], [1, "admission_not_reopened", "closed", [box.B]]);
    assert.deepEqual(box.pending(), [box.B], "the other root is open again");
  });

  test("a rollback that loses the race for an abandoned release changes nothing", { timeout: 60000 }, async () => {
    const box = staged(), killed = start(box.publishArgs(), { ...FAST, settleSeconds: 60 });
    await killed.logged("admission stays closed");
    killed.child.kill("SIGKILL");
    await killed.closed;
    const left = box.trees(), file = path.join(box.A, ".zmx-release/pending.json");
    const winner = JSON.stringify({ ...json(file), nonce: "22222222-2222-4222-8222-222222222222" });
    const lost = hooked(box.rollbackArgs, "writeFileSync",
      `(file, ...rest) => { if (String(file).includes("takeover-")) once(() => write(${JSON.stringify(file)}, ${JSON.stringify(winner)})); return native(file, ...rest); }`);
    assert.equal(refused(lost, "release_in_progress").nonce, "22222222-2222-4222-8222-222222222222");
    assert.deepEqual([box.trees(), fs.readFileSync(file, "utf8"), box.temporary()], [left, winner, []]);
  });

  test("an edit in the last moment is kept, and a file that lands wrong is noticed", () => {
    const edited = staged(), file = path.join(edited.A, "mmx/SKILL.md"), before = fs.readFileSync(file, "utf8");
    const stopped = hooked(edited.publishArgs(), "openSync",
      `(file, ...rest) => { if (String(file).includes(".tmp-")) once(() => fs.appendFileSync(${JSON.stringify(file)}, "somebody's edit\\n")); return native(file, ...rest); }`);
    assert.deepEqual([stopped.report.reason, stopped.report.detail, stopped.report.admission], ["target_changed", [file], "closed"]);
    assert.equal(fs.readFileSync(file, "utf8"), before + "somebody's edit\n");
    assert.deepEqual(edited.temporary(), []);

    const box = staged(), wrong = path.join(box.B, "zcode/SKILL.md"), old = tree(box.docs);
    const damaged = hooked(box.publishArgs(), "renameSync",
      `(from, to) => { native(from, to); if (to === ${JSON.stringify(wrong)}) fs.appendFileSync(to, "damage"); }`);
    assert.deepEqual([damaged.report.reason, damaged.report.detail, damaged.report.admission], ["verification_failed", [wrong], "closed"]);
    assert.deepEqual(tree(box.docs), old);
  });

  test("files changed by somebody else stop a release or a rollback before admission closes", () => {
    const cases = [
      ["an edited skill file", box => append(path.join(box.B, "zcode/scripts/review.js"), "\n"), "target_changed", "B/zcode/scripts/review.js"],
      ["a new file inside a skill", box => fs.writeFileSync(path.join(box.A, "mmx/notes.md"), "mine\n"), "target_changed", "A/mmx/notes.md"],
      ["a removed file", box => fs.unlinkSync(path.join(box.A, "mmx/README.md")), "target_changed", "A/mmx/README.md"],
      ["an edited contract", box => append(path.join(box.docs, CONTRACT[0]), "edited\n"), "target_changed", "docs/" + CONTRACT[0]],
      ["an edited joint skill", box => append(path.join(box.A, "agy/SKILL.md"), "edited\n"), "joint_marker_mismatch", "A/agy/SKILL.md"],
      ["an edited batch", box => append(path.join(box.stage, "files/mmx/SKILL.md"), "edited\n"), "record_changed", "stage/files/mmx/SKILL.md"],
    ];
    for (const [name, edit, reason, file] of cases) {
      const box = staged();
      edit(box);
      const left = box.trees();
      assert.deepEqual(refused(run(box.publishArgs()), reason).slice(0, 1), [path.join(box.base, file)], name);
      assert.deepEqual([box.trees(), box.pending(), fs.existsSync(box.backup)], [left, [], false], name);
    }
    const box = staged();
    assert.equal(run(box.publishArgs()).status, 0);
    append(path.join(box.docs, CONTRACT[1]), "edited after the release\n");
    const left = box.trees();
    assert.deepEqual(refused(run(box.rollbackArgs), "target_changed"), [path.join(box.docs, CONTRACT[1])]);
    assert.deepEqual([box.trees(), box.pending()], [left, []]);
  });

  test("links and missing directories are refused, and nothing is followed", () => {
    const outside = path.join(scratch, "outside");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "SKILL.md"), "outside\n");
    const swap = (file, target) => { fs.renameSync(file, file + ".moved"); fs.symlinkSync(target, file); };
    const cases = [
      ["a linked skill", box => swap(path.join(box.B, "mmx"), path.join(box.A, "mmx")), "target_not_physical"],
      ["a dangling skill link", box => swap(path.join(box.B, "zcode"), path.join(box.base, "gone")), "target_not_physical"],
      ["a linked file", box => swap(path.join(box.A, "mmx/SKILL.md"), path.join(outside, "SKILL.md")), "unsafe_path"],
      ["a dangling file link", box => fs.symlinkSync(path.join(box.base, "gone"), path.join(box.A, "mmx/dangling.md")), "unsafe_path"],
      ["a linked directory inside a skill", box => swap(path.join(box.A, "mmx/scripts"), outside), "unsafe_path"],
      ["a linked contract", box => swap(path.join(box.docs, CONTRACT[0]), path.join(outside, "SKILL.md")), "unsafe_path"],
      ["a root that is gone", box => fs.renameSync(box.B, box.B + ".moved"), "target_unavailable"],
      ["a root behind a link", box => swap(box.B, box.B + ".moved"), "target_not_physical"],
      ["an open state directory", box => fs.chmodSync(path.join(box.A, ".zmx-release"), 0o755), "release_state_invalid"],
      ["no state directory", box => fs.rmdirSync(path.join(box.A, ".zmx-release")), "release_state_invalid"],
    ];
    for (const [name, damage, reason] of cases) {
      const box = staged();
      damage(box);
      const result = run(box.publishArgs());
      assert.deepEqual([result.status, result.report.reason], [1, reason], name + result.stdout);
      assert.equal(fs.existsSync(box.backup), false, name);
      for (const root of [box.A, box.B]) assert.equal(fs.existsSync(path.join(root, ".zmx-release/pending.json")), false, name);
    }
    assert.equal(fs.readFileSync(path.join(outside, "SKILL.md"), "utf8"), "outside\n");
    const box = world();
    fs.symlinkSync(box.A, path.join(box.base, "alias"));
    fs.symlinkSync(box.base, box.base + "-alias");
    for (const given of [path.join(box.base, "alias"), path.join(box.base + "-alias", "A")]) {
      refused(run(box.stageArgs().map(value => value === box.A ? given : value)), "target_not_physical");
    }
    assert.equal(fs.existsSync(box.stage), false);
  });

  test("a new contract or joint file must name the version it was written against", () => {
    const box = world(), untouched = box.trees();
    const named = refused(run(box.stageArgs("next", [])), "replaced_version_not_named");
    assert.deepEqual(named.map(entry => entry.replaces), [EXTRA + "=" + digest(path.join(box.A, EXTRA)), ...CONTRACT.map(name => name + "=" + digest(path.join(box.docs, name)))]);
    assert.equal(fs.existsSync(path.join(box.stage, "batch.json")), false, "a refused batch cannot be published");
    box.stage += "-2";
    append(path.join(box.docs, CONTRACT[0]), "a later edit\n");
    assert.deepEqual(refused(run(box.stageArgs()), "replaced_version_not_named").map(entry => entry.file), [path.join(box.docs, CONTRACT[0])]);
    assert.deepEqual({ ...box.trees(), docs: null }, { ...untouched, docs: null });
  });

  test("a file missing from the release is never deleted silently", () => {
    const box = world();
    assert.deepEqual(refused(run(box.stageArgs("dropped")), "joint_repin_failed").includes("mmx/README.md"), true);
    for (const root of [box.A, box.B]) fs.unlinkSync(path.join(root, JOINT));
    fs.unlinkSync(path.join(box.B, "cross-validation"));
    fs.symlinkSync(path.join(box.A, "cross-validation"), path.join(box.B, "cross-validation"));
    for (const root of [box.A, box.B]) fs.renameSync(path.join(root, "agy"), path.join(root, "agy-gone"));
    box.stage += "-2";
    assert.deepEqual(refused(run(box.stageArgs("dropped")), "file_dropped"), [box.A, box.B].map(root => path.join(root, "mmx/README.md")));
  });

  test("a publisher installed in a target refuses to replace itself", () => {
    const box = staged(), copy = path.join(box.A, "zcode-mmx-review/scripts/publish.js");
    const child = node([copy, ...box.publishArgs()]);
    refused({ ...child, report: JSON.parse(child.stdout) }, "publisher_inside_target");
  });

  test("option mistakes are usage errors and create nothing", () => {
    const box = world();
    for (const args of [[], ["other"], ["stage", "--out", box.stage], ["publish", "--stage", box.stage, "--backup", box.base], ["rollback"],
      ["publish", "--stage", box.stage, "--backup", box.backup, "--drain-timeout-seconds", "0.5"], ["stage", "--apply"],
      box.stageArgs().concat("--extra", "agy/SKILL.md=" + box.extra), box.stageArgs().concat("--replaces", CONTRACT[0] + "=abc"),
      box.stageArgs().concat("--commit", "HEAD"), ["rollback", "--backup", box.backup, "--stage", box.stage]]) {
      const child = node(main(args));
      assert.equal(child.status, 2, args.join(" ") + child.stdout);
      assert.match(child.stderr, /^usage error: /);
      assert.equal(child.stdout, "");
    }
    assert.deepEqual([fs.existsSync(box.stage), fs.existsSync(box.backup)], [false, false]);
    const { TIMING } = require(publisher);
    assert.ok(TIMING.drainSeconds >= 995 + 20 && TIMING.settleSeconds >= 60, JSON.stringify(TIMING));
  });
});

describe("entry", { skip: process.platform === "win32" && "release leases need POSIX" }, () => {
  function realRun(box, name, hook) {
    const packet = path.join(box.base, "packet.json"), out = path.join(box.base, name);
    fs.writeFileSync(packet, JSON.stringify({ facts: [{ id: "F1", text: "fact" }] }));
    const child = node([...(hook ? ["--require", hook] : []), path.join(box.A, "zcode-mmx-review/scripts/review-run.js"),
      "run", "--backend", "real", "--material-kind", "other", "--packet", packet, "--out", out]);
    assert.equal(child.status, 2, child.stdout + child.stderr);
    assert.deepEqual(fs.readdirSync(out), ["preflight.json"]);
    return json(path.join(out, "preflight.json"));
  }

  test("a release that finishes after the entry's first line is noticed, whichever modules it had loaded", () => {
    const box = world(), mark = path.join(box.A, ".zmx-release/release.json");
    const finish = (name, when) => {
      const file = path.join(box.base, name + ".cjs");
      fs.writeFileSync(file, `const Module = require("node:module"), load = Module._load;
const finish = () => require("node:fs").writeFileSync(${JSON.stringify(mark)}, ${JSON.stringify(name)});
Module._load = function (request, ...rest) { ${when} };\n`);
      return file;
    };
    const siblings = finish("before the first sibling", 'if (request === "../../zcode/scripts/review.js") finish(); return load.call(this, request, ...rest);');
    const leasing = finish("before the lease", 'const loaded = load.call(this, request, ...rest); return request === "./release-lease.js" ? { ...loaded, acquire: root => { finish(); return loaded.acquire(root); } } : loaded;');
    const first = realRun(box, "first", siblings);
    assert.deepEqual([first.reason, first.native_requests, first.status], ["release_changed", 0, "preflight_failed"]);
    assert.match(first.remediation[0], /new --out/);
    assert.notEqual(realRun(box, "same", null).reason, "release_changed", "an unchanged mark goes on to the runtime checks");
    assert.equal(realRun(box, "second", leasing).reason, "release_changed");
  });

  test("an unreadable mark is not accepted", { skip: asRoot && "root reads everything" }, () => {
    const box = world(), mark = path.join(box.A, ".zmx-release/release.json");
    fs.writeFileSync(mark, "one release");
    fs.chmodSync(mark, 0o000);
    assert.equal(realRun(box, "unreadable", null).reason, "release_changed");
  });

  test("a run that starts while the release settles is turned away", { timeout: 60000 }, async () => {
    const box = staged();
    const publishing = start(box.publishArgs(), { ...FAST, settleSeconds: 4 });
    await publishing.logged("admission stays closed for 4 s more");
    assert.equal(realRun(box, "settling", null).reason, "release_in_progress");
    assert.equal(acquire(box.B), "release_in_progress", "an entry that reads no mark is kept out by the closed admission");
    publishing.child.kill("SIGINT");
    assert.equal((await publishing.closed).report.status, "published", "a signal cannot cut the settling time short");
    assert.notEqual(realRun(box, "reopened", null).reason, "release_in_progress");
  });
});
