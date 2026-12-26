"use strict";

const fs = require("node:fs");
const path = require("node:path");

const skills = fs.realpathSync(path.resolve(__dirname, "../.."));

// Load the checkout wrappers, never a fixture, installed skill or caller-supplied script.
function wrapper(side) {
  const file = path.join(skills, side, "scripts", side + "-chat.js");
  if (fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile()) {
    throw new Error("real " + side + " wrapper must be a regular checkout file");
  }
  return file;
}

// Keep provider-specific authentication and network settings with their own CLI.
// Only names of inherited variables are archived, never credentials or their values.
function selectEnvironment(pattern) {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => pattern.test(key)));
}

function parentMarginSeconds(globalSlot, supervisorMarginSeconds) {
  return Math.max(globalSlot === "1" ? 180 : 60, supervisorMarginSeconds + 15);
}

function inspectRealBackend({ timeoutSeconds, envBase, mmxBinDir }) {
  const host = {
    ...envBase,
    ...selectEnvironment(/^(HOME|USERPROFILE|USER|LOGNAME|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|LC_CTYPE|TERM|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|ZMX_RELEASE_LEASE)$/i),
  };
  const zcode = {
    ...host,
    ...selectEnvironment(/^ZCODE_(DATA_BASE_DIR|PERSONAL_PROVIDER_CONFIG_FILE|HTTP_PROXY|NO_PROXY|AGENT_CA_CERT)$/),
    ZCODE_CLI_MODE: process.platform === "win32" ? "guarded" : "plan",
  };
  const mmx = {
    ...host,
    ...selectEnvironment(/^(MINIMAX_(BASE_URL|API_KEY|GROUP_ID|REGION)|MMX_(CONFIG_DIR|API_KEY|GLOBAL_SLOT|KEEP_PROXY|KEY_POOL|CLI_ENTRY|REQUIRE_PATH_LAUNCHER|NPM_GLOBAL_ROOT)|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|XDG_CONFIG_HOME)$/i),
  };
  if (mmxBinDir !== undefined) {
    if (!path.isAbsolute(mmxBinDir)) throw new Error("--mmx-bin-dir requires an absolute directory");
    const executable = process.platform === "win32" ? "mmx.cmd" : "mmx";
    fs.accessSync(path.join(mmxBinDir, executable), fs.constants.X_OK);
    mmx.PATH = [fs.realpathSync(mmxBinDir), host.PATH].filter(Boolean).join(path.delimiter);
    delete mmx.MMX_CLI_ENTRY;
    mmx.MMX_REQUIRE_PATH_LAUNCHER = "1";
  }
  const wrappers = { zcode: wrapper("zcode"), mmx: wrapper("mmx") };
  const margin = parentMarginSeconds(mmx.MMX_GLOBAL_SLOT, require(wrappers.zcode).SUPERVISOR_MARGIN_SECONDS);
  const env = { zcode, mmx };
  const proofs = Object.fromEntries(Object.keys(wrappers).map(side =>
    [side, require(wrappers[side]).preflightRequestBudget(env[side])]));
  return { wrappers, env, proofs, deadlineMs: (timeoutSeconds + margin) * 1000 };
}

function createRealBackend(options, requireModelSelection) {
  let inspected;
  try { inspected = inspectRealBackend(options); }
  catch { throw Object.assign(new Error("Invalid runtime selection"), { reason: "invalid_runtime_selection" }); }
  const { proofs, ...runtime } = inspected;
  // Check the actual filtered environment before even the native version probe.
  const modelSelection = requireModelSelection(runtime.env.zcode);
  const nativeEntries = {};
  for (const [side, proof] of Object.entries(proofs)) {
    if (!proof.ok || !/^[a-f0-9]{64}$/.test(proof.entry_sha256)) {
      throw Object.assign(new Error(`${side}: cannot enforce the native request budget (${proof.reason || "missing entry fingerprint"}). No model request dispatched.`),
        { side, reason: proof.reason ?? "missing_entry_fingerprint" });
    }
    nativeEntries[side] = proof.entry_sha256;
  }
  // Probe the pinned runtime before either side can spend a model request.
  const checked = require(runtime.wrappers.zcode).preflightRequestBudget(runtime.env.zcode, { checkVersion: true });
  if (!checked.ok || !checked.version_probe?.ok || checked.entry_sha256 !== nativeEntries.zcode) {
    const reason = checked.reason || "runtime_identity_changed";
    throw Object.assign(new Error("ZCode preflight failed: " + reason + ". No model request dispatched."),
      { side: "zcode", reason, version_probe: checked.version_probe });
  }
  return { ...runtime, nativeEntries, versionProbe: checked.version_probe, modelSelection };
}

module.exports = { createRealBackend, inspectRealBackend, parentMarginSeconds };
