"use strict";
// Bounded teardown for processes a test owns. Nothing is looked up by name,
// by port or through the host's process list. A process is signalled only
// when this test run spawned it (a ChildProcess) or when a fixture recorded
// its pid together with a marker that this test run put into its command
// line. A live pid whose command line does not carry the marker is never
// touched: for a recorded pid that proves the original process exited and
// the pid was reused.
//
// Two answers are never guessed (V2.2.3):
// - Existence: only ESRCH proves a pid is gone. EPERM/EACCES mean it exists
//   but cannot be signalled; any other result is unknown, and unknown is not
//   "exited".
// - Identity: a command-line query that failed (timeout, no permission, no
//   query tool) proves nothing about the pid. It is not evidence of reuse,
//   so the pid is neither signalled nor reported as exited: the run fails
//   and names it.
const childProcess = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");

const TERM_GRACE_MS = 1500;
const KILL_GRACE_MS = 5000;
const owned = new Set();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function track(target) { owned.add(target); return target; }
function untrack(target) { owned.delete(target); return target; }

// "alive", "gone" (only ESRCH), or "unknown <code>": an answer that must not
// be read as either of the other two.
function presence(pid) {
  try { process.kill(pid, 0); }
  catch (error) {
    if (error.code === "ESRCH") return "gone";
    if (error.code === "EPERM" || error.code === "EACCES") return "alive";
    return `unknown ${error.code || "error"}`;
  }
  // kill(0) also succeeds for a zombie: it exists as a reaped-pending entry
  // and can never run again. On Linux that state is readable directly; a
  // state that cannot be read is unknown, not "gone".
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).trimStart().startsWith("Z") ? "gone" : "alive";
    } catch (error) { return `unknown ${error.code || "error"}`; }
  }
  return "alive";
}

function signal(pid, name) {
  // Returns the empty string on success, otherwise the errno code: stop()
  // surfaces it so a real survivor is diagnosable instead of silent.
  try { process.kill(pid, name); return ""; } catch (error) { return error.code || "ERR"; }
}
// A ChildProcess is signalled through its own handle when it has one: on
// Windows that cannot reach a process which merely reused the number.
function signalTarget(target, name) {
  if (typeof target.kill !== "function") return signal(Number(target.pid), name);
  let accepted = false;
  try { accepted = target.kill(name) === true; }
  catch (error) { return error.code || "ERR"; }
  return accepted ? "" : "not accepted";
}

// { ok: true, line } when the query answered (an empty line is an answer: no
// such process), { ok: false, reason } when it did not. A failure is never
// turned into an answer.
function commandLine(pid) {
  // powershell.exe lives outside the directories CreateProcess searches by
  // default, so it is resolved absolutely and never through PATH.
  const powershell = path.join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows",
    "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const query = process.platform === "win32"
    ? { file: powershell, args: ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`] }
    : { file: "ps", args: ["-o", "command=", "-p", String(pid)] };
  let status = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const run = childProcess.spawnSync(query.file, query.args, { encoding: "utf8", timeout: 15000, shell: false });
    if (run.error) return { ok: false, reason: `query ${run.error.code || "error"}` };
    if (run.status === 0) return { ok: true, line: run.stdout || "" };
    status = run.status;
  }
  return { ok: false, reason: `query exit ${status}` };
}

// target: a ChildProcess this test spawned, or { pid, marker } for a
// descendant a fixture recorded. Returns "exited", "pid reused; the recorded
// process exited", "survived ..." or "unverified ...". ESRCH from a signal
// means the owned process is gone - whatever the pid belongs to afterwards
// is not ours - so it always reads as exited. "unverified" means this run
// could not prove the pid's existence or ownership: it was not signalled and
// it is not reported as exited.
async function stop(target) {
  const pid = Number(target.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return "exited";
  const recorded = typeof target.marker === "string" && target.marker.length > 0;
  if (!recorded && (target.exitCode !== null || target.signalCode !== null)) return "exited";
  if (recorded) {
    const state = presence(pid);
    if (state === "gone") return "exited";
    if (state !== "alive") return `unverified (${state}); not signalled`;
    const query = commandLine(pid);
    if (!query.ok) return `unverified (command line ${query.reason}); not signalled`;
    if (!query.line.includes(target.marker)) return `pid reused; the recorded process exited (cmdline=${JSON.stringify(query.line.slice(0, 120))})`;
  }
  const closed = typeof target.once === "function" ? new Promise(resolve => target.once("close", resolve)) : null;
  const gone = async () => (closed
    ? await Promise.race([closed.then(() => true), sleep(100).then(() => false)])
    : presence(pid) === "gone");
  const termErr = signalTarget(target, "SIGTERM");
  if (termErr === "ESRCH") return "exited";
  const began = performance.now();
  let killErr = "";
  let escalated = false;
  while (performance.now() - began < TERM_GRACE_MS + KILL_GRACE_MS) {
    if (await gone()) return "exited";
    if (!escalated && performance.now() - began >= TERM_GRACE_MS) {
      escalated = true;
      killErr = signalTarget(target, "SIGKILL");
      if (killErr === "ESRCH") return "exited";
    }
    await sleep(100);
  }
  if (await gone()) return "exited";
  if (recorded) {
    // The pid is still there: say which process it is, or say that this
    // could not be established. A failed query is not a reuse.
    const again = commandLine(pid);
    if (!again.ok) return `unverified (command line ${again.reason}) after SIGKILL; termErr=${termErr || "none"} killErr=${killErr || "none"}`;
    if (!again.line.includes(target.marker)) return "pid reused; the recorded process exited";
  }
  return `survived (alive after SIGKILL; termErr=${termErr || "none"} killErr=${escalated ? (killErr || "none") : "not_sent"})`;
}

// Stops everything still tracked. A process that outlived both signals fails
// the run by name instead of being left behind; a recorded pid that can no
// longer be proven to belong to this run is left alone on purpose; a pid
// whose existence or ownership could not be established fails the run too,
// because it was neither stopped nor shown to be gone.
async function teardown() {
  const problems = [];
  for (const target of owned) {
    const outcome = await stop(target);
    if (outcome === "exited" || outcome.startsWith("pid reused")) owned.delete(target);
    else problems.push(`pid ${target.pid}: ${outcome}`);
  }
  if (problems.length) throw new Error(`test-owned processes not confirmed exited: ${problems.join("; ")}`);
}

module.exports = { track, untrack, stop, teardown, presence, commandLine };
