"use strict";
// Deliberately synthetic. This pinned fixture never invokes a CLI, network,
// subprocess, or loads user configuration. It exercises the real batch archive.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const argv = process.argv.slice(2);
const value = flag => argv[argv.indexOf(flag) + 1];
const promptFile = value("--prompt-file");
const bytes = fs.readFileSync(promptFile);
const configBytes = fs.readFileSync(value("--profile-file"));
const digest = data => createHash("sha256").update(data).digest("hex");
// These are per-attempt events in the batch-owned sealed input directory. Their
// identities are established by that archive, not by a caller-provided path.
fs.writeFileSync(path.join(path.dirname(promptFile), "fixture-start.json"),
  JSON.stringify({ started_ms: Date.now(), pid: process.pid, stdin_ended: false }), { flag: "wx", mode: 0o600 });
const delay = Number(process.env.MMX_DURABLE_FIXTURE_DELAY_MS);
if (!Number.isSafeInteger(delay) || delay < 0 || delay > 120000) throw new Error("invalid fixture delay");
const failed = bytes.toString("utf8").startsWith("FIXTURE_TRANSPORT_FAIL");
let stdinEnded = false;
let delayElapsed = false;
let emitted = false;
let graceTimer = null;
const emit = () => {
  if (emitted) return;
  emitted = true;
  // The grace timer must not outlive the receipt: a live timer keeps the event
  // loop alive, so the process lingered for the rest of the 2 s grace after
  // its receipt was already written (~2 s per shard on a Windows host).
  if (graceTimer !== null) { clearTimeout(graceTimer); graceTimer = null; }
  // The stdin is never read for content. Releasing it lets the process exit
  // once stdout is flushed, even when the batch never ends stdin.
  process.stdin.destroy();
  const receipt = { status: failed ? "api_error" : "ok", backend: "fixture", synthetic: true,
    // These protocol fields simulate a child CLI; they are never real evidence.
    cli_invoked: true, text: "SYNTHETIC_MMX_REVIEW", model: "offline-fixture",
    complete: true, truncated: false, stop_reason: "end_turn", exit_code: failed ? 1 : 0,
    observed_exit_code: failed ? 1 : 0, observed_signal: null, local_process_exit_observed: true,
    batch_attempt_id: process.env.ZMX_BATCH_ATTEMPT_ID,
    batch_material_sha256: digest(bytes), batch_config_sha256: digest(configBytes), fixture_stdin_ended: stdinEnded };
  fs.writeFileSync(path.join(path.dirname(promptFile), "fixture-end.json"), JSON.stringify({ ended_ms: Date.now() }),
    { flag: "wx", mode: 0o600 });
  process.stdout.write(JSON.stringify(receipt) + "\n");
  process.exitCode = failed ? 1 : 0;
};
// The batch ends this fixture's stdin. The receipt waits for the simulated
// transport time AND records whether the EOF was observed: on a loaded host
// the first timer tick can fire before the stdin end event, so emitting in
// the timer alone reported ended=false for a stdin the batch did close. The
// EOF gets a bounded 2 s grace past the delay; a batch that never ends stdin
// is still reported as ended=false when the grace expires. The grace timer is
// cleared when the receipt is emitted, so the exit follows the receipt instead
// of the end of the grace.
process.stdin.on("end", () => { stdinEnded = true; if (delayElapsed) emit(); });
process.stdin.resume();
setTimeout(() => {
  delayElapsed = true;
  // EOF first: emit at once and leave no timer behind. Otherwise wait for the
  // EOF within the grace, then emit with ended=false.
  if (stdinEnded) return emit();
  graceTimer = setTimeout(emit, 2000);
}, delay);
