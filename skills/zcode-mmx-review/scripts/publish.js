#!/usr/bin/env node
"use strict";

// Publish one commit of zcode, mmx and zcode-mmx-review to every installed
// skills root, together with the contract files they mirror.
//
//   stage     copy the commit into a new batch directory and record what each target holds
//   publish   close admission, wait for running reviews, back up, replace, verify, settle, reopen
//   rollback  give every target back what the backup recorded for it
//
// publish and rollback only report unless --apply is given. A rollback restores
// each target on its own. It never makes the roots or the contract equal.

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { setTimeout: sleep } = require("node:timers/promises");
const { liveReaders, processState, processStamp, stateDirectory } = require("./release-lease.js");
const { parentMarginSeconds } = require("./real-round.js");
const { TIMEOUT_PROFILES } = require("./review-run.js");
const { SUPERVISOR_MARGIN_SECONDS } = require("../../zcode/scripts/zcode-chat.js");

const SKILLS = Object.freeze(["mmx", "zcode", "zcode-mmx-review"]);
// The contract lives outside the skills. The entry's directory carries mirrors of it.
const CONTRACT = Object.freeze(["zcode-mmx-review.md", "provider-agent-review.md"]);
const MIRROR = "zcode-mmx-review/";
// Maintained in another repository, but it quotes the entry's command line.
const EXTRAS = Object.freeze(["cross-validation/SKILL.md"]);
const JOINT = ".gstack-cross-validation-release.json";
const TIMING = Object.freeze({
  // A review may run until its parent deadline plus the kill grace.
  drainSeconds: Math.max(...Object.values(TIMEOUT_PROFILES)) + parentMarginSeconds("1", SUPERVISOR_MARGIN_SECONDS) + 20,
  // Entry 0.5.0 reads no release mark. One that already loaded old modules
  // must find admission closed, so it stays closed this long after the change.
  settleSeconds: 60,
  pollSeconds: 1,
});

class Refusal extends Error {
  constructor(reason, detail) { super(reason); this.reason = reason; this.detail = detail; }
}
const refuse = (reason, detail) => { throw new Refusal(reason, detail); };
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const lstat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
const byName = ([a], [b]) => a < b ? -1 : 1;
function saveNew(file, bytes, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, bytes, { flag: "wx", mode });
  fs.chmodSync(file, mode);
}
const saveJson = (file, value) => saveNew(file, JSON.stringify(value, null, 2) + "\n");

// ---------------------------------------------------------------------------
// Files. A target is a physical directory and nothing below it may be a link.
// ---------------------------------------------------------------------------

function physicalDirectory(directory) {
  if (!path.isAbsolute(directory) || !lstat(directory)) refuse("target_unavailable", directory);
  if (!lstat(directory).isDirectory() || fs.realpathSync.native(directory) !== directory) refuse("target_not_physical", directory);
  return directory;
}

function inside(base, name) {
  let file = base;
  const parts = name.split("/");
  for (const [i, part] of parts.entries()) {
    file = path.join(file, part);
    const stat = lstat(file);
    if (!/^[A-Za-z0-9_.-]+$/.test(part) || part === "." || part === ".." ||
        (stat && (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()))) refuse("unsafe_path", file);
  }
  return file;
}

function describe(file) {
  return { sha256: sha256(fs.readFileSync(file)), mode: fs.lstatSync(file).mode & 0o777 };
}

// Same content and executable bit. Two absent files are the same too.
function same(a, b) {
  return a === undefined || b === undefined ? a === b : a.sha256 === b.sha256 && (a.mode & 0o100) === (b.mode & 0o100);
}

function walk(base, name, found) {
  for (const entry of fs.readdirSync(path.join(base, name), { withFileTypes: true })) {
    const child = name + "/" + entry.name;
    if (entry.name === ".DS_Store") continue;
    if (entry.isDirectory()) walk(base, child, found);
    else found[child] = describe(inside(base, child));
  }
}

// What a target holds now: the three skills in full, plus the single files this batch manages.
function snapshot(target) {
  const found = {};
  physicalDirectory(target.path);
  for (const skill of target.kind === "skills" ? SKILLS : []) {
    physicalDirectory(path.join(target.path, skill));
    walk(target.path, skill, found);
  }
  for (const name of target.singles) {
    const file = inside(target.path, name);
    if (lstat(file)) found[name] = describe(file);
  }
  return found;
}

// How to get from one recorded state to another. A file that matches neither
// was changed by somebody else, so it stops the operation.
function transition(current, from, to) {
  const write = [], remove = [], foreign = [];
  for (const name of Object.keys({ ...current, ...from, ...to }).sort()) {
    if (same(current[name], to[name])) continue;
    if (!same(current[name], from[name])) foreign.push(name);
    else (to[name] ? write : remove).push(name);
  }
  return { write, remove, foreign };
}

// Replace one file atomically. Inside a skills root the temporary file goes to
// the state directory, so a crash never leaves a stray file in a skill.
function replaceFile(target, name, bytes, mode, unchanged = () => true) {
  const file = inside(target.path, name);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  const temporary = path.join(target.kind === "skills" ? stateDirectory(target.path) : target.path, ".tmp-" + randomUUID());
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (!unchanged(lstat(file) ? describe(file) : undefined)) refuse("target_changed", [file]);
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Joint marker of agy, mmx and cross-validation
// ---------------------------------------------------------------------------

// Every pinned file must match, or a new marker would approve somebody else's edit.
function checkJoint(root) {
  let marker;
  try { marker = readJson(path.join(root, JOINT)); } catch { refuse("joint_marker_invalid", root); }
  const files = Object.fromEntries(Object.entries(marker.files ?? {}).sort(byName));
  if (marker.format !== 1 || marker.state !== "active" || marker.release_id !== sha256(JSON.stringify(files))) refuse("joint_marker_invalid", root);
  const changed = Object.keys(files).filter(name => {
    try { return sha256(fs.readFileSync(path.join(root, name))) !== files[name]; } catch { return true; }
  });
  if (changed.length) refuse("joint_marker_mismatch", changed.map(name => path.join(root, name)));
  return files;
}

// Let the release's own re-pin tool write the new marker for a copy of the
// joint files. The result is then installed like any other file of the batch.
function newJointMarker(out, index, root, extras) {
  const view = path.join(out, "joint-" + index);
  fs.mkdirSync(view, { mode: 0o700 });
  fs.symlinkSync(path.join(out, "files/mmx"), path.join(view, "mmx"));
  for (const name of Object.keys(checkJoint(root)).filter(name => !name.startsWith("mmx/"))) {
    saveNew(path.join(view, name), fs.readFileSync(extras[name] ? path.join(out, "extras", name) : path.join(root, name)));
  }
  const repin = spawnSync(process.execPath, [path.join(out, "files/mmx/scripts/repin-release.js"),
    "--root", view, "--base-manifest", path.join(root, JOINT)], { encoding: "utf8", timeout: 60000 });
  if (repin.status !== 0) refuse("joint_repin_failed", (repin.stderr || String(repin.error)).trim().slice(-400));
  checkJoint(view);
  return path.join(view, JOINT);
}

// ---------------------------------------------------------------------------
// stage
// ---------------------------------------------------------------------------

function readCommit(repo, commit) {
  const git = (args, input) => {
    const run = spawnSync("git", ["-C", repo, ...args], { input, maxBuffer: 256 * 1024 * 1024 });
    if (run.status !== 0) refuse("git_failed", (run.stderr?.toString() || String(run.error)).trim().slice(-400));
    return run.stdout;
  };
  const id = git(["rev-parse", "--verify", commit + "^{commit}"]).toString().trim();
  const listed = git(["ls-tree", "-r", "-z", "--full-tree", id, "--", ...SKILLS.map(skill => "skills/" + skill)]).toString()
    .split("\0").filter(Boolean).map(line => /^(\d+) \w+ ([0-9a-f]+)\tskills\/(.+)$/s.exec(line).slice(1));
  const unsafe = listed.filter(([mode]) => !["100644", "100755"].includes(mode));
  if (unsafe.length) refuse("unsafe_path", unsafe.map(([, , name]) => name));
  const output = git(["cat-file", "--batch"], listed.map(([, blob]) => blob + "\n").join(""));
  const files = {};
  let offset = 0;
  for (const [mode, blob, name] of listed) {
    const header = output.indexOf(10, offset);
    const [found, type, size] = output.toString("latin1", offset, header).split(" ");
    if (found !== blob || type !== "blob") refuse("git_failed", name);
    offset = header + 1 + Number(size) + 1;
    files[name] = { bytes: output.subarray(header + 1, offset - 1), mode: mode === "100755" ? 0o755 : 0o644 };
  }
  return { id, files };
}

function stage({ out, roots, contractDir, repo, commit, extras: given, replaces }) {
  const directories = [...roots, contractDir].map(physicalDirectory);
  if (new Set(directories).size !== directories.length) refuse("target_repeated", directories);
  const source = readCommit(repo, commit);
  for (const name of ["zcode/SKILL.md", "mmx/SKILL.md", "mmx/scripts/repin-release.js", MIRROR + "scripts/review-run.js", ...CONTRACT.map(name => MIRROR + name)]) {
    if (!source.files[name]) refuse("source_incomplete", name);
  }
  fs.mkdirSync(out, { mode: 0o700 });
  const keep = (directory, name, bytes, mode) => {
    const file = inside(out, directory + "/" + name);
    saveNew(file, bytes, mode);
    return describe(file);
  };
  const files = Object.fromEntries(Object.entries(source.files).map(([name, { bytes, mode }]) => [name, keep("files", name, bytes, mode)]));
  const extras = Object.fromEntries(Object.entries(given).map(([name, file]) => [name, keep("extras", name, fs.readFileSync(file), 0o644)]));
  const targets = roots.map((root, index) => {
    // A root may reach another skill through a link to a root of this batch, which then owns the file.
    const own = Object.keys(extras).filter(name => {
      const holder = path.join(root, path.dirname(name));
      if (lstat(holder)?.isDirectory()) return true;
      if (!lstat(holder) || !roots.includes(path.dirname(fs.realpathSync.native(holder)))) refuse("extra_not_reachable", path.join(root, name));
      return false;
    });
    const joint = lstat(path.join(root, JOINT)) !== undefined;
    if (!joint && ["agy", "cross-validation"].every(name => lstat(path.join(root, name)))) refuse("joint_marker_invalid", root);
    const target = { kind: "skills", path: root, singles: [...own, ...(joint ? [JOINT] : [])] };
    const after = { ...files, ...Object.fromEntries(own.map(name => [name, extras[name]])) };
    if (joint) after[JOINT] = describe(newJointMarker(out, index, root, extras));
    return { ...target, before: snapshot(target), after };
  });
  const contract = { kind: "contract", path: contractDir, singles: [...CONTRACT] };
  targets.push({ ...contract, before: snapshot(contract), after: Object.fromEntries(CONTRACT.map(name => [name, files[MIRROR + name]])) });
  // These files have other editors. Whoever stages a new version must name the
  // one it was written against, so that a later edit is never overwritten.
  const unnamed = targets.flatMap(target => target.singles.filter(name => name !== JOINT && target.before[name] &&
    !same(target.before[name], target.after[name]) && replaces[name] !== target.before[name].sha256)
    .map(name => ({ file: path.join(target.path, name), replaces: `${name}=${target.before[name].sha256}` })));
  if (unnamed.length) refuse("replaced_version_not_named", unnamed);
  // Names the content only, so the same commit staged twice is the same release.
  const content = [files, extras].map(group => Object.entries(group).sort(byName).map(([name, { sha256: digest, mode }]) => [name, digest, mode]));
  const batch = { format: 1, release_id: sha256(JSON.stringify(content)), commit: source.id, created_at: new Date().toISOString(), targets };
  const planned = summary(batch, inspect(targets, "before", "after"));
  saveJson(path.join(out, "batch.json"), batch);
  return { status: "staged", stage: out, ...planned };
}

function stagedFile(directory, target, name) {
  if (target.kind === "contract") return path.join(directory, "files", MIRROR + name);
  if (name === JOINT) return path.join(directory, "joint-" + target.index, JOINT);
  return path.join(directory, EXTRAS.includes(name) ? "extras" : "files", name);
}

const savedFile = (directory, target, name) => path.join(directory, String(target.index), name);

// Read a batch or a backup and prove that its files are still the recorded ones.
function load(directory, file, sourceOf, state) {
  let value;
  try { value = readJson(path.join(directory, file)); } catch { refuse("record_unreadable", path.join(directory, file)); }
  if (value.format !== 1 || !Array.isArray(value.targets)) refuse("record_unreadable", path.join(directory, file));
  value.targets.forEach((target, index) => { target.index = index; });
  const changed = value.targets.flatMap(target => Object.keys(target[state]).map(name => [sourceOf(directory, target, name), target[state][name].sha256]))
    .filter(([source, digest]) => { try { return sha256(fs.readFileSync(source)) !== digest; } catch { return true; } });
  if (changed.length) refuse("record_changed", [...new Set(changed.map(([source]) => source))]);
  return value;
}

// ---------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------

const pendingFile = root => path.join(stateDirectory(root) ?? refuse("release_state_invalid", root), "pending.json");

function holderOf(root) {
  const file = pendingFile(root);
  if (!lstat(file)) return null;
  try {
    const { release_id, action, pid, process_start, nonce, backup, started_at } = readJson(file);
    if (!/^[0-9a-f-]{36}$/.test(nonce)) throw new Error("no nonce");
    return { root, release_id, action, pid, process: processState(pid, process_start), nonce, backup, started_at,
      ...(backup ? { rollback: rollbackCommand(backup) } : {}) };
  } catch { return { root, process: "unknown" }; }
}

// A rollback may take over from a dead publisher of the same release. Nothing else may.
const abandoned = (holder, release) => holder.process === "gone" && holder.release_id === release;

// Creating pending.json picks the single publisher. A takeover is claimed per
// abandoned file, so two rollbacks cannot both win it.
function closeAdmission(roots, info) {
  const closed = [], taken = [];
  try {
    for (const root of roots) {
      const file = pendingFile(root), holder = holderOf(root);
      if (holder && (info.action !== "rollback" || !abandoned(holder, info.release_id))) refuse("release_in_progress", holder);
      const claim = holder ? path.join(path.dirname(file), "takeover-" + holder.nonce) : file;
      try { saveNew(claim, JSON.stringify(info) + "\n"); }
      catch (error) {
        if (error.code === "EEXIST") refuse("release_in_progress", { ...holderOf(root), file: claim });
        fs.rmSync(claim, { force: true }); // half written, for example on a full disk
        throw error;
      }
      if (holder) {
        // The claim keeps other rollbacks out, so the holder cannot change after this check.
        const found = holderOf(root);
        if (found?.nonce !== holder.nonce) { fs.unlinkSync(claim); refuse("release_in_progress", found); }
        fs.renameSync(claim, file);
      }
      (holder ? taken : closed).push(root);
    }
  } catch (error) {
    throw withClosed(error, [...taken, ...reopen(closed, info)]);
  }
  return taken.length > 0;
}

// Returns the roots that could not be reopened.
function reopen(roots, info) {
  return roots.filter(root => {
    try {
      if (holderOf(root)?.nonce === info.nonce) fs.unlinkSync(pendingFile(root));
      return false;
    } catch { return true; }
  });
}

function withClosed(error, roots) {
  return roots.length ? Object.assign(error, { stillClosed: roots }) : error;
}

async function drain(roots, io) {
  const deadline = performance.now() + io.timing.drainSeconds * 1000;
  for (let shown; ;) {
    const readers = roots.flatMap(root => liveReaders(root).map(reader => ({ root, ...reader })));
    if (io.signal) refuse("interrupted", io.signal);
    if (!readers.length) return;
    if (performance.now() >= deadline) refuse("drain_timeout", readers);
    const now = readers.map(reader => reader.name + " " + reader.state).join(", ");
    if (now !== shown) io.log(`waiting for ${readers.length} review process(es): ${shown = now}`);
    await sleep(io.timing.pollSeconds * 1000);
  }
}

// ---------------------------------------------------------------------------
// publish and rollback
// ---------------------------------------------------------------------------

const rootsOf = record => record.targets.filter(target => target.kind === "skills").map(target => target.path);
const rollbackCommand = backup => `node ${quote(__filename)} rollback --backup ${quote(backup)} --apply`;
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";

// What each target needs. Stops when one of them holds something unexpected.
function inspect(targets, from, to) {
  const plan = targets.map(target => {
    const current = snapshot(target);
    return { target, current, ...transition(current, target[from], target[to]) };
  });
  const at = key => plan.flatMap(step => step[key].map(name => path.join(step.target.path, name)));
  if (at("foreign").length) refuse("target_changed", at("foreign"));
  if (to === "after" && at("remove").length) refuse("file_dropped", at("remove"));
  return plan;
}

function summary(record, plan) {
  return { release_id: record.release_id, commit: record.commit, targets: plan.map(({ target, current, write, remove }) => {
    const changed = write.filter(name => current[name]);
    return { path: target.path, unchanged: Object.keys(current).length - changed.length - remove.length,
      changed, added: write.filter(name => !current[name]), set_aside: remove };
  }) };
}

function confirm(target, state) {
  const { write, remove, foreign } = transition(snapshot(target), {}, target[state]);
  const wrong = [...write, ...remove, ...foreign];
  if (wrong.length) refuse("verification_failed", wrong.map(name => path.join(target.path, name)));
}

function confirmRoots(roots) {
  for (const root of roots) {
    if (lstat(path.join(root, JOINT))) checkJoint(root);
    const doctor = spawnSync(process.execPath, [path.join(root, "zcode-mmx-review/scripts/review-run.js"), "doctor", "--offline", "--json"],
      { encoding: "utf8", timeout: 60000 });
    if (doctor.status !== 0) refuse("verification_failed", { root, doctor: (doctor.stdout || doctor.stderr || String(doctor.error)).slice(-400) });
  }
}

// Checks that need nothing from the targets yet.
function preconditions(record, action) {
  if (process.platform === "win32") refuse("unsupported_platform", process.platform);
  const roots = rootsOf(record), self = fs.realpathSync.native(__filename);
  if (roots.some(root => self.startsWith(root + path.sep))) refuse("publisher_inside_target", self);
  const holder = roots.map(physicalDirectory).map(holderOf).find(found => found && (action !== "rollback" || !abandoned(found, record.release_id)));
  if (holder) refuse("release_in_progress", holder);
  const process_start = processStamp(process.pid);
  if (!process_start) refuse("self_start_unavailable", "/bin/ps cannot report this process");
  return { roots, info: { format: 1, release_id: record.release_id, action, pid: process.pid, process_start, nonce: randomUUID() } };
}

// The part both directions share. Until the first file changes, a failure
// reopens admission. After that it stays closed and only a rollback opens it.
async function cutover({ record, from, to, roots, info, sourceOf, io }) {
  let keepClosed = closeAdmission(roots, info);
  io.log("admission closed");
  try {
    await drain(roots, io);
    const change = ({ target, current, write, remove }) => {
      for (const name of [...write, ...remove]) {
        if (io.signal) refuse("interrupted", io.signal);
        const wanted = target[to][name], now = current[name];
        keepClosed = true;
        if (wanted) {
          // A release only decides the executable bit. A backup knows the exact mode.
          const mode = to === "after" && now && (now.mode & 0o100) === (wanted.mode & 0o100) ? now.mode : wanted.mode;
          replaceFile(target, name, fs.readFileSync(sourceOf(target, name)), mode, found => same(found, now));
        } else {
          // Added by the release: moved out of the skill, not deleted.
          const aside = path.join(stateDirectory(target.path), "set-aside-" + info.nonce, name);
          fs.mkdirSync(path.dirname(aside), { recursive: true, mode: 0o700 });
          fs.renameSync(inside(target.path, name), aside);
        }
      }
      confirm(target, to);
    };
    const plan = inspect(record.targets, from, to);
    plan.filter(step => step.target.kind === "skills").forEach(change);
    confirmRoots(roots);
    // The live contract follows only after every mirror of it is in place.
    plan.filter(step => step.target.kind === "contract").forEach(change);
    const mark = JSON.stringify({ format: 1, release_id: record.release_id, action: info.action, completed_at: new Date().toISOString(), nonce: info.nonce }) + "\n";
    for (const root of roots) replaceFile({ kind: "skills", path: root }, ".zmx-release/release.json", mark, 0o600);
    io.log(`verified; admission stays closed for ${io.timing.settleSeconds} s more`);
    await sleep(io.timing.settleSeconds * 1000);
  } catch (error) {
    throw withClosed(error, keepClosed ? roots : reopen(roots, info));
  }
  const left = reopen(roots, info);
  if (left.length) throw withClosed(new Refusal("admission_not_reopened", left.map(pendingFile)), left);
  io.log("admission reopened");
}

async function publish({ stage: directory, backup, apply }, io) {
  const batch = load(directory, "batch.json", stagedFile, "after");
  const { roots, info } = preconditions(batch, "publish");
  const plan = inspect(batch.targets, "before", "after");
  for (const root of roots) if (lstat(path.join(root, JOINT))) checkJoint(root);
  const planned = { ...summary(batch, plan), running: roots.flatMap(liveReaders) };
  if (!apply) return { status: "rehearsed", ...planned };
  if (plan.every(step => !step.write.length)) return { status: "already_published", ...planned };
  // Each target can go back to what it holds now, whatever the other ones hold.
  const record = { format: 1, release_id: batch.release_id, commit: batch.commit, created_at: new Date().toISOString(), stage: directory,
    targets: plan.map(({ target: { kind, path: base, singles, after }, current }) => ({ kind, path: base, singles, before: current, after })) };
  fs.mkdirSync(backup, { mode: 0o700 });
  for (const [index, target] of record.targets.entries()) {
    for (const name of Object.keys(target.before)) saveNew(savedFile(backup, { index }, name), fs.readFileSync(inside(target.path, name)));
  }
  saveJson(path.join(backup, "record.json"), record);
  load(backup, "record.json", savedFile, "before");
  io.log(`backup: ${backup}`);
  io.rollback = rollbackCommand(backup);
  await cutover({ record: batch, from: "before", to: "after", roots, info: { ...info, backup }, io,
    sourceOf: (target, name) => stagedFile(directory, target, name) });
  return { status: "published", backup, rollback: io.rollback, ...summary(batch, plan) };
}

async function rollback({ backup, apply }, io) {
  const record = load(backup, "record.json", savedFile, "before");
  const { roots, info } = preconditions(record, "rollback");
  const plan = inspect(record.targets, "after", "before");
  if (!apply) return { status: "rehearsed", ...summary(record, plan), running: roots.flatMap(liveReaders) };
  io.rollback = rollbackCommand(backup);
  await cutover({ record, from: "after", to: "before", roots, info: { ...info, backup }, io,
    sourceOf: (target, name) => savedFile(backup, target, name) });
  return { status: "rolled_back", backup, ...summary(record, plan) };
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

const USAGE = `usage: publish.js stage --out NEW_DIR --root DIR [--root DIR]... --contract-dir DIR [--repo DIR] [--commit REV]
           [--extra ${EXTRAS[0]}=FILE] [--replaces NAME=SHA256]...
       publish.js publish --stage DIR --backup NEW_DIR [--drain-timeout-seconds N] [--apply]
       publish.js rollback --backup DIR [--drain-timeout-seconds N] [--apply]
       publish and rollback only report what they would do unless --apply is given`;
const OPTIONS = Object.freeze({
  stage: ["--out", "--root", "--contract-dir", "--repo", "--commit", "--extra", "--replaces"],
  publish: ["--stage", "--backup", "--drain-timeout-seconds"],
  rollback: ["--backup", "--drain-timeout-seconds"],
});

function parse([action, ...rest], timing) {
  const usage = message => { throw Object.assign(new Error(message), { usage: true }); };
  if (!Object.hasOwn(OPTIONS, action ?? "")) usage("expected stage, publish or rollback");
  const args = { action, apply: false, roots: [], extras: {}, replaces: {}, repo: path.resolve(__dirname, "../../.."), commit: "HEAD",
    drainSeconds: timing.drainSeconds };
  const once = new Set();
  while (rest.length) {
    const flag = rest.shift();
    if (flag === "--apply" && action !== "stage") { args.apply = true; continue; }
    if (!OPTIONS[action].includes(flag) || !rest.length || rest[0].startsWith("--")) usage(`unknown option or missing value: ${flag}`);
    const value = rest.shift(), [, name, given] = /^([^=]+)=(.+)$/.exec(value) ?? [];
    if (!["--root", "--extra", "--replaces"].includes(flag) && once.size === once.add(flag).size) usage(`repeated option: ${flag}`);
    if (flag === "--root") args.roots.push(value);
    else if (flag === "--contract-dir") args.contractDir = value;
    else if (flag === "--commit") args.commit = value;
    else if (flag === "--extra") {
      if (!EXTRAS.includes(name)) usage(`--extra accepts only ${EXTRAS.join(", ")}`);
      args.extras[name] = path.resolve(given);
    } else if (flag === "--replaces") {
      if (![...EXTRAS, ...CONTRACT].includes(name) || !/^[0-9a-f]{64}$/.test(given)) usage("--replaces needs NAME=SHA256 of a contract or extra file");
      args.replaces[name] = given;
    } else if (flag === "--drain-timeout-seconds") {
      args.drainSeconds = Number(value);
      if (!(args.drainSeconds >= timing.drainSeconds)) usage(`--drain-timeout-seconds must be at least ${timing.drainSeconds}`);
    } else args[flag.slice(2)] = path.resolve(value);
  }
  const needed = { stage: ["out", "contractDir"], publish: ["stage", "backup"], rollback: ["backup"] }[action];
  if (needed.some(key => !args[key]) || (action === "stage" && !args.roots.length)) usage(`missing option for ${action}`);
  if (args.commit.startsWith("-")) usage("--commit needs a revision");
  const created = { stage: args.out, publish: args.backup }[action];
  if (created && (lstat(created) || !lstat(path.dirname(created))?.isDirectory())) usage(`must be a new directory with an existing parent: ${created}`);
  return args;
}

async function main(argv, { timing = TIMING } = {}) {
  const io = { log: message => process.stderr.write(message + "\n"), timing, signal: null, rollback: null };
  const onSignal = signal => { io.signal = signal; io.log(`${signal}: stopping at the next safe point`); };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, onSignal);
  // A terminal or pipe that goes away must not stop a release halfway either.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
  try {
    const args = parse(argv, timing);
    io.timing = { ...timing, drainSeconds: args.drainSeconds };
    const result = await { stage, publish, rollback }[args.action](args, io);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return 0;
  } catch (error) {
    if (error.usage) { process.stderr.write(`usage error: ${error.message}\n${USAGE}\n`); return 2; }
    const reason = error.reason ?? (error.code ? "io_error" : "internal_error");
    const failure = { status: error.stillClosed ? "failed" : "refused", reason, detail: error.detail ?? String(error.message) };
    io.log(`${failure.status}: ${reason}`);
    if (error.stillClosed) {
      Object.assign(failure, { admission: "closed", roots: error.stillClosed, rollback: io.rollback });
      io.log(`admission stays closed. Roll back with:\n${io.rollback}`);
    }
    process.stdout.write(JSON.stringify(failure, null, 2) + "\n");
    return 1;
  } finally { for (const signal of signals) process.removeListener(signal, onSignal); }
}

module.exports = { TIMING, main };

if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; });
