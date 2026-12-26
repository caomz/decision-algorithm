"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { baseDirectories, isolatedEnv } = require("./offline-test.js");

function refuse(message) {
  throw Object.assign(new Error(message), { code: "ZMX_TEST_ENV" });
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function requireRunRoot() {
  if (process.env.ZMX_OFFLINE_TEST === "1" && process.env.ZMX_TEST_RUN_ROOT) {
    try {
      const root = fs.realpathSync.native(process.env.ZMX_TEST_RUN_ROOT);
      const tmp = fs.realpathSync.native(os.tmpdir());
      if (inside(root, tmp) && fs.statSync(tmp).isDirectory()) return { root, tmp };
    } catch { /* An absent or inaccessible root is not an offline run. */ }
  }
  const suite = path.basename(path.resolve(__dirname, "../.."));
  refuse("offline test entry required: run node skills/" + suite + "/tests/support/offline-test.js");
}

// Validate at import time, before a test can create files or load a wrapper.
const { root: runRoot, tmp: runTmp } = requireRunRoot();
const locations = ["HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP", "APPDATA", "LOCALAPPDATA",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"];
let sandbox;

function checkDirectory(key, directory) {
  if (directory && path.isAbsolute(directory)) {
    try {
      const real = fs.realpathSync.native(directory);
      if (inside(runRoot, real) && fs.statSync(real).isDirectory()) return;
    } catch { /* Refuse missing directories and broken links. */ }
  }
  refuse("offline test " + key + " must stay inside the run root: " + directory);
}

function cleanEnv(extra = {}) {
  sandbox ??= isolatedEnv(fs.mkdtempSync(path.join(runTmp, "zmx-test-env-")));
  const env = { ...sandbox, ...extra };
  for (const key of Object.keys(extra)) {
    const canonical = key.toUpperCase();
    if (key !== canonical && (canonical === "PATH" || locations.includes(canonical))) {
      refuse("ambiguous offline environment key: " + key);
    }
    if (locations.includes(key)) checkDirectory(key, extra[key]);
  }
  // An explicitly empty PATH tests the missing-launcher path. Otherwise
  // fixture bins precede the same system directories as the runner.
  if (extra.PATH === undefined) env.PATH = sandbox.PATH;
  else if (extra.PATH !== "") {
    const base = baseDirectories();
    const additions = extra.PATH.split(path.delimiter);
    for (const entry of additions) if (!base.includes(entry)) checkDirectory("PATH", entry);
    env.PATH = [...new Set([...additions, ...base])].join(path.delimiter);
  }
  return env;
}

// Simulate a polluted host for the nested-entry sentinel test without ever
// giving it a real host PATH or credentials.
function sentinelEnv(bin) {
  return cleanEnv({ PATH: bin, HTTP_PROXY: "http://sentinel.invalid", NODE_OPTIONS: "--no-warnings",
    ZCODE_TOKEN: "sentinel", MMX_API_KEY: "sentinel" });
}

module.exports = { cleanEnv, sentinelEnv, baseDirectories };
