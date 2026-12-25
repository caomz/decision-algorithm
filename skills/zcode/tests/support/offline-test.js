#!/usr/bin/env node
"use strict";

// Run one suite with: node skills/<suite>/tests/support/offline-test.js [files...]
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const PREFIX = "zmx-test-";
const PROVIDER = /^(zcode|mmx)([.\-].*)?$/i;
const SYSTEM_KEYS = ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"];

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

function runTests(files, env) {
  return new Promise(resolve => {
    // Node copies this key from the parent even with an explicit env if it
    // is absent. An own undefined value suppresses the copy and is omitted.
    env.NODE_V8_COVERAGE = undefined;
    const child = spawn(process.execPath, ["--test", ...files], { env, shell: false, stdio: "inherit" });
    const interrupt = () => child.kill("SIGINT");
    const terminate = () => child.kill("SIGTERM");
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", terminate);
    child.on("error", error => process.stderr.write("offline-test: " + error.message + "\n"));
    child.once("close", (code, signal) => {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
      resolve(code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 2));
    });
  });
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

async function main(argv) {
  let root, base, created;
  let code = 2;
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
    root = fs.mkdtempSync(path.join(base, PREFIX));
    created = fs.lstatSync(root, { bigint: true });
    if (!created.isDirectory() || fs.realpathSync.native(root) !== root) throw new Error("unsafe run root");
    fs.chmodSync(root, 0o700);
    code = await runTests(files, { ...isolatedEnv(root), ZMX_OFFLINE_TEST: "1", ZMX_TEST_RUN_ROOT: root });
  } catch (error) {
    process.stderr.write("offline-test refused: " + error.message + "\n");
  } finally {
    if (root) {
      try { removeRunRoot(root, base, created); }
      catch (error) {
        process.stderr.write("offline-test cleanup failed, leftover " + root + ": " + error.message + "\n");
        code = 2;
      }
    }
  }
  return code;
}

module.exports = { main, resolveTempRoot, baseDirectories, isolatedEnv };
if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; });
