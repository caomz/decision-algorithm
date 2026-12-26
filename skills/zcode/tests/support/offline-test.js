#!/usr/bin/env node
"use strict";

// Run one suite with: node skills/<suite>/tests/support/offline-test.js [files...]
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const PREFIX = "zmx-test-";
const PROVIDER = /^(zcode|mmx)([.\-].*)?$/i;
const SYSTEM_KEYS = ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"];
// On POSIX the runner leads its own process group, so whatever the tests leave
// running can still be found and stopped once the runner has exited. Windows
// has no such group. A process that opened its own session is outside it:
// tests must track() those, and only what they write is noticed here.
const GROUPED = process.platform !== "win32";
const SETTLE_MS = 1000, TERM_GRACE_MS = 1000, KILL_GRACE_MS = 5000, RECHECK_MS = 200;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function baseDirectories() {
  const node = path.dirname(process.execPath);
  if (process.platform !== "win32") return [node, "/usr/bin", "/bin"];
  const windows = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  return [node, path.join(windows, "System32"), windows];
}

function checkLocation(directory, label) {
  const segments = directory.split(process.platform === "win32" ? /[\\/]/ : "/");
  if (segments.some(segment => /^archives$/i.test(segment))) {
    throw new Error(label + " must not contain an Archives segment");
  }
}

// Resolve before creating anything. An explicitly named volume must never
// silently fall back to a different disk, even in CI.
function resolveTempRoot(env = process.env) {
  const explicit = env.ZMX_TEST_TMP_ROOT !== undefined;
  if (!explicit && env.CI !== "true") throw new Error("ZMX_TEST_TMP_ROOT is required outside CI");
  const label = explicit ? "ZMX_TEST_TMP_ROOT" : "CI temporary directory";
  // Match os.tmpdir() precedence when testing a supplied environment.
  const candidate = explicit ? env.ZMX_TEST_TMP_ROOT : env === process.env ? os.tmpdir() :
    (process.platform === "win32" ? env.TEMP || env.TMP : env.TMPDIR || env.TMP || env.TEMP) || os.tmpdir();
  if (!candidate || !path.isAbsolute(candidate)) throw new Error(label + " must be absolute");
  checkLocation(candidate, label);
  let base;
  try { base = fs.realpathSync.native(candidate); }
  catch (error) { throw new Error(label + " must already exist and be accessible (" + error.code + ")"); }
  checkLocation(base, label + " realpath");
  const stat = fs.statSync(base);
  if (!stat.isDirectory()) throw new Error(label + " must be a directory");
  try {
    fs.accessSync(base, fs.constants.W_OK | fs.constants.X_OK);
    if (process.platform !== "win32" && !(stat.mode & 0o222)) throw new Error();
  } catch { throw new Error(label + " must be writable"); }
  return base;
}

function isolatedEnv(root) {
  const dir = name => path.join(root, name);
  for (const name of ["home", "tmp", "config", "cache", "data", "appdata", "localappdata"]) {
    fs.mkdirSync(dir(name), { mode: 0o700 });
  }
  const env = {
    PATH: baseDirectories().join(path.delimiter), LANG: "C.UTF-8", CI: "true",
    // mmx-chat.js locates the login keychain via os.userInfo(), bypassing HOME.
    MMX_KEY_POOL: "0",
    HOME: dir("home"), USERPROFILE: dir("home"),
    XDG_CONFIG_HOME: dir("config"), XDG_CACHE_HOME: dir("cache"), XDG_DATA_HOME: dir("data"),
    APPDATA: dir("appdata"), LOCALAPPDATA: dir("localappdata"),
    TMPDIR: dir("tmp"), TMP: dir("tmp"), TEMP: dir("tmp"),
  };
  if (process.platform === "win32") {
    for (const key of SYSTEM_KEYS) if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function runTests(files, env, started) {
  return new Promise(resolve => {
    // Node copies this key from the parent even with an explicit env if it
    // is absent. An own undefined value suppresses the copy and is omitted.
    env.NODE_V8_COVERAGE = undefined;
    const child = spawn(process.execPath, ["--test", ...files], { env, shell: false, stdio: "inherit", detached: GROUPED });
    started(child);
    child.on("error", error => process.stderr.write("offline-test: " + error.message + "\n"));
    child.once("close", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 2)));
  });
}

// Signal 0 only asks. False means ESRCH, the one answer that proves the group
// is gone. A pid is not reused while a group with that id exists, so a group
// that answers is the one this entry started.
function signalGroup(pgid, name) {
  // kill(-1) and kill(0) would reach processes this run does not own.
  if (!Number.isSafeInteger(pgid) || pgid <= 1) throw new Error("invalid process group");
  try { process.kill(-pgid, name); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

// "pid command" of every live member. An unreaped zombie still answers kill(0)
// but can never run again, so it is not listed. Without an answer from ps a
// group that still exists counts as alive.
function liveMembers(pgid) {
  const query = spawnSync("ps", ["-o", "pid=,pgid=,stat=,command=", "-g", String(pgid)], {
    env: { PATH: baseDirectories().join(path.delimiter), LANG: "C.UTF-8" }, encoding: "utf8", timeout: 5000, shell: false,
  });
  if (query.status !== 0) return signalGroup(pgid, 0) ? ["(ps gave no answer)"] : [];
  return query.stdout.split("\n").map(line => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line))
    .filter(row => row && Number(row[2]) === pgid && !row[3].startsWith("Z")).map(row => row[1] + " " + row[4]);
}

// Gives the group up to ms to empty and returns whoever is still alive.
async function remaining(pgid, ms) {
  const end = performance.now() + ms;
  while (signalGroup(pgid, 0)) {
    if (performance.now() >= end) return liveMembers(pgid);
    await sleep(20);
  }
  return [];
}

// Returns null when the tests left nothing running, otherwise what they left
// and the signal that stopped it (null: nothing did).
async function stopLeftovers(pgid) {
  const left = await remaining(pgid, SETTLE_MS);
  if (!left.length) return null;
  const list = left.slice(0, 10).map(line => "\n  " + line.slice(0, 200)).join("");
  for (const [name, grace] of [["SIGTERM", TERM_GRACE_MS], ["SIGKILL", KILL_GRACE_MS]]) {
    signalGroup(pgid, name);
    if (!(await remaining(pgid, grace)).length) return { name, list };
  }
  return { name: null, list };
}

function removeRunRoot(root, base, created) {
  const current = fs.lstatSync(root, { bigint: true });
  if (!created || !current.isDirectory() || current.isSymbolicLink() ||
      current.dev !== created.dev || current.ino !== created.ino ||
      fs.realpathSync.native(root) !== root || path.dirname(root) !== base ||
      fs.realpathSync.native(base) !== base || !path.basename(root).startsWith(PREFIX)) {
    throw new Error("run root identity or parent changed");
  }
  fs.rmSync(root, { recursive: true, maxRetries: 5, retryDelay: 100 });
  if (fs.lstatSync(root, { throwIfNoEntry: false })) throw new Error("run root still exists");
}

// Processes first, files second: a survivor could write into the run root again
// after its removal. Returns whether the tests had cleaned up after themselves.
async function cleanUp(root, base, created, child) {
  const left = GROUPED && child?.pid ? await stopLeftovers(child.pid) : null;
  if (left) {
    process.stderr.write("offline-test: tests left processes running, " +
      (left.name ? "stopped with " + left.name : "and SIGKILL did not stop them") + ":" + left.list + "\n");
    if (!left.name) throw new Error("processes of this run are still alive");
  }
  removeRunRoot(root, base, created);
  // A writer outside the group cannot be stopped here, but it must not pass.
  await sleep(RECHECK_MS);
  if (fs.lstatSync(root, { throwIfNoEntry: false })) throw new Error("run root was created again after its removal");
  return !left;
}

async function main(argv) {
  let root, base, created, child;
  let code = 2;
  // The runner is not in the terminal's foreground group, so signals reach the
  // run only through here. They stay handled until the run root is gone.
  const handlers = ["SIGINT", "SIGTERM", ...(GROUPED ? ["SIGHUP"] : [])].map(name => [name, () => {
    if (!GROUPED) child?.kill(name);
    else if (child?.pid && child.exitCode === null && child.signalCode === null) signalGroup(child.pid, name);
  }]);
  try {
    if (process.env.ZMX_OFFLINE_TEST === "1") throw new Error("already inside the offline entry");
    const found = fs.readdirSync(baseDirectories()[0]).filter(name => PROVIDER.test(name));
    if (found.length) throw new Error("provider launcher beside node: " + found.join(", "));
    base = resolveTempRoot();
    const suite = path.resolve(__dirname, "..");
    const files = argv.length ? argv.map(file => path.resolve(file)) :
      fs.readdirSync(suite).filter(name => name.endsWith(".test.js")).sort().map(name => path.join(suite, name));
    if (!files.length || files.some(file => !fs.statSync(file).isFile() ||
        fs.realpathSync(file).startsWith(path.join(suite, "release") + path.sep))) {
      throw new Error("expected explicit test files outside tests/release");
    }
    for (const [name, handler] of handlers) process.on(name, handler);
    root = fs.mkdtempSync(path.join(base, PREFIX));
    created = fs.lstatSync(root, { bigint: true });
    if (!created.isDirectory() || fs.realpathSync.native(root) !== root) throw new Error("unsafe run root");
    fs.chmodSync(root, 0o700);
    code = await runTests(files, { ...isolatedEnv(root), ZMX_OFFLINE_TEST: "1", ZMX_TEST_RUN_ROOT: root },
      started => { child = started; });
  } catch (error) {
    process.stderr.write("offline-test refused: " + error.message + "\n");
  } finally {
    if (root) {
      try { if (!await cleanUp(root, base, created, child)) code = 2; }
      catch (error) {
        process.stderr.write("offline-test cleanup failed, leftover " + root + ": " + error.message + "\n");
        code = 2;
      }
    }
    for (const [name, handler] of handlers) process.off(name, handler);
  }
  return code;
}

module.exports = { main, resolveTempRoot, baseDirectories, isolatedEnv };
if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; });
