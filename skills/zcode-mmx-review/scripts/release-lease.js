"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");

const LEASE_ENV = "ZMX_RELEASE_LEASE";
const leasePattern = /^reader-(\d+)-[0-9a-f-]{36}$/;

function exists(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  return null;
}

function liveParent(state, lease) {
  const match = leasePattern.exec(lease || "");
  if (!match || !exists(path.join(state, lease))?.isFile()) return false;
  try {
    const stamp = processStamp(match[1]);
    return stamp && fs.readFileSync(path.join(state, lease), "utf8").trim() === stamp;
  }
  catch { return false; }
}

function processStamp(pid) {
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8", env: { LC_ALL: "C" }, timeout: 2000,
  });
  return result.status === 0 ? result.stdout.trim() : "";
}

function acquire(skillsRoot) {
  const state = path.join(skillsRoot, ".zmx-release");
  const info = exists(state);
  if (!info) return;
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) {
    throw Object.assign(new Error("Invalid managed review release state directory."), { reason: "release_state_invalid" });
  }
  const inherited = process.env[LEASE_ENV];
  if (inherited?.startsWith(`reader-${process.pid}-`) && liveParent(state, inherited)) return;
  const lease = `reader-${process.pid}-${randomUUID()}`;
  const file = path.join(state, lease);
  const stamp = processStamp(process.pid);
  if (!stamp) throw Object.assign(new Error("Cannot identify the managed review process."), { reason: "release_state_invalid" });
  // Register first. A publisher closes admission before it counts readers.
  fs.writeFileSync(file, stamp + "\n", { flag: "wx", mode: 0o600 });
  const release = () => { try { fs.unlinkSync(file); } catch {} };
  try {
    if (exists(path.join(state, "pending.json")) && !liveParent(state, inherited)) {
      throw Object.assign(new Error("Managed review release in progress. Check the pending cutover before retrying."),
        { reason: "release_in_progress" });
    }
  } catch (error) {
    release();
    throw error;
  }
  process.env[LEASE_ENV] = lease;
  process.once("exit", release);
}

module.exports = { acquire };
