#!/usr/bin/env node
"use strict";
// zcode-mmx-review · 统一入口。只有显式选择 real 才会调用供应商。
// 让 ZCode 与 MMX 两侧拿到同一个逻辑审核包 P，并用同一个校验器
// （skills/zcode/scripts/review.js 的 validateReview）判定有效票。
// verify 只做相对本地记录的自洽核查。

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { isDeepStrictEqual } = require("node:util");
const loadedRelease = releaseMark(); // before any sibling is loaded
const { buildPrompt, validateReview, validateIds, strictJson } = loadSibling("zcode/scripts/review.js", () => require("../../zcode/scripts/review.js"));
const mmxProfile = loadSibling("mmx/profiles/local.json", () => require("../../mmx/profiles/local.json"));
const { keySwitchReason } = loadSibling("mmx/scripts/mmx-native-budget.js", () => require("../../mmx/scripts/mmx-native-budget.js"));
const { DEFAULT_TIMEOUT_SECONDS: zcodeDefaultTimeout, SUPERVISOR_MARGIN_SECONDS, providerConfigPath, readRawStream } = loadSibling("zcode/scripts/zcode-chat.js", () => require("../../zcode/scripts/zcode-chat.js"));
// Keep the CLI usable for zero-request accounting even with a broken install:
// a failed sibling load is remembered by its skills-relative name and never
// rethrown. Library callers still get the original load error. The function
// declaration is hoisted, so the loads above can use it.
function loadSibling(relative, load = () => require("../../" + relative)) {
  if (loadSibling.missing) return {};
  try { return load(); }
  catch (error) {
    if (require.main !== module) throw error;
    loadSibling.missing = relative;
    return {};
  }
}

// Every finished release or rollback replaces this file. A real run reads it
// again under its lease: a different mark means that this process may have
// loaded modules of two releases. An unreadable mark (null) is never accepted.
function releaseMark() {
  try { return fs.readFileSync(path.resolve(__dirname, "../../.zmx-release/release.json"), "utf8"); }
  catch (error) { return error.code === "ENOENT" ? "" : null; }
}

const ENTRY_VERSION = "0.6.1";
// Pinned archive inputs for local verification only. A compatible replay never authorizes a retry.
const ENTRY_COMPAT = Object.freeze({
  "0.6.0": Object.freeze({
    "review-run.js": "b33c3854ee0fd0034750702ce2e3e58d3deeb37d823c38d0cf459ccbe2a258ca",
    "review.js": "39f8297d5b1f7d37093d1ba1d2947f5940cbd66c4839042f9557ba157c7569c7",
    "review-v1.schema.json": "f269a080098ecb4ab34ed8fd5aa4e76206ba662a6358be7fbd5451e9392bc546",
    sharding: "79b9cea8af59eafde98dd2b47ca1b386ef67c41fa01003e864d75a3e92dd4143",
    coverage: "dcde4174d4f28309949238c87e0eb84ff08ec504a2c7122c7f0385c6255ddc71",
    planning: Object.freeze({ attachment_budget_bytes: 65536, max_shard_bytes: 65536 }),
    forbiddenRecord: null,
  }),
  "0.5.1": Object.freeze({
    "review-run.js": "01ebbcbe84c0964e79820d26619cbddefa2b01acbd03679c3ab771072f3c7f17",
    "review.js": "39f8297d5b1f7d37093d1ba1d2947f5940cbd66c4839042f9557ba157c7569c7",
    "review-v1.schema.json": "f269a080098ecb4ab34ed8fd5aa4e76206ba662a6358be7fbd5451e9392bc546",
    sharding: "a6645f688c65ccd7bd91309ffe423d3e00c20df53a1655f0ed9add1688d7f025",
    coverage: "8a079204305a08ccd2d4031f5fb3593efe3fd5c4be973494882866caf43796d4",
    planning: Object.freeze({ attachment_budget_bytes: 24576, max_shard_bytes: 24576 }),
    forbiddenRecord: null,
  }),
  "0.5.0": Object.freeze({
    "review-run.js": "4ced29b2ef2e799b4c22e850ae5b845ab735fa3846a8c862cdc39005c6be2ca8",
    "review.js": "39f8297d5b1f7d37093d1ba1d2947f5940cbd66c4839042f9557ba157c7569c7",
    "review-v1.schema.json": "f269a080098ecb4ab34ed8fd5aa4e76206ba662a6358be7fbd5451e9392bc546",
    sharding: "f10fb7464edc07002eabe230651f125dcac1e9b5714ed49e52789f96e8605333",
    coverage: "8a079204305a08ccd2d4031f5fb3593efe3fd5c4be973494882866caf43796d4",
    planning: Object.freeze({ attachment_budget_bytes: 24576, max_shard_bytes: 24576 }),
    forbiddenRecord: null,
  }),
  "0.4.7": Object.freeze({
    "review-run.js": "8a4e9a782c763985389a50defbf8a16712337eff58e3c4b70ec626d0ec21c7eb",
    "review.js": "39f8297d5b1f7d37093d1ba1d2947f5940cbd66c4839042f9557ba157c7569c7",
    "review-v1.schema.json": "f269a080098ecb4ab34ed8fd5aa4e76206ba662a6358be7fbd5451e9392bc546",
    sharding: "a26f9e1643bd4604cf09ded474960a48d4ea6332102405b881f4d786dc761de6",
    coverage: "8a079204305a08ccd2d4031f5fb3593efe3fd5c4be973494882866caf43796d4",
    planning: Object.freeze({ attachment_budget_bytes: 24576, max_shard_bytes: 24576 }),
    forbiddenRecord: "zcode-model-selection.json",
  }),
});
// Only the unified real review uses this deployment's exact-pair contract.
// Standalone wrappers and fixture adjudication retain their original behavior.
const REAL_MODEL_POLICY = Object.freeze({ zcode: "GLM-5.4", mmx: "MiniMax-M4" });
// ZCode has no model flag of its own, so the wrapper pins this selection for
// one request. The host's default stays whatever the user works with.
const ZCODE_PIN = Object.freeze({ model_id: REAL_MODEL_POLICY.zcode, reasoning_level: "max" });
function reviewProviderId(env = process.env) {
  const id = env.ZCODE_REVIEW_PROVIDER_ID || "bigmodel-api";
  return id.length <= 64 && /^(?:account:)?[a-z0-9]+(?:-[a-z0-9]+){0,7}$/.test(id) ? id : null;
}
function matchesRealModelPolicy(policy) {
  return policy !== null && typeof policy === "object" && !Array.isArray(policy) &&
    Object.keys(policy).length === 2 && Object.entries(REAL_MODEL_POLICY)
      .every(([side, model]) => Object.hasOwn(policy, side) && policy[side] === model);
}
const SKILLS = path.resolve(__dirname, "../.."); // <repo>/skills
const DEFAULT_TIMEOUT_SECONDS = 900;
const MMX_WRAPPER_MARGIN_SECONDS = 30;
const REAL_KILL_GRACE_SECONDS = 12;
const MATERIAL_KINDS = Object.freeze(["video", "change", "plan", "content", "other"]);
const LIMITS = Object.freeze({
  materialMaxBytes: 192 * 1024,
  realAttachmentMaxBytes: 64 * 1024, // 单次零工具审核的附件预算，包括渲染指令和 schema
  patchMaxBytes: 128 * 1024,
  logTailBytes: 8 * 1024,
  fakeProcessMs: 30000,   // fixture 父进程对每个假 wrapper 的截止时间
  cancelGraceMs: 5000,    // SIGTERM 后最多等 5 秒再 SIGKILL
  timeoutMin: 1,
  timeoutMax: 3600 - MMX_WRAPPER_MARGIN_SECONDS,
  defaultTimeout: DEFAULT_TIMEOUT_SECONDS,
  defaultMaxTokens: 524288,
});
const PLANNING = Object.freeze({
  attachment_budget_bytes: LIMITS.realAttachmentMaxBytes, max_shard_bytes: LIMITS.realAttachmentMaxBytes,
});
const TIMEOUT_PROFILES = Object.freeze({ default: DEFAULT_TIMEOUT_SECONDS, video: DEFAULT_TIMEOUT_SECONDS });
const ZCODE_WRAPPER = path.join(__dirname, "../tests/fixtures/backends/zcode-fake-wrapper.cjs");
const MMX_WRAPPER = path.join(__dirname, "../tests/fixtures/backends/mmx-fake-wrapper.cjs");
const SCENARIOS_FILE = path.join(__dirname, "../tests/fixtures/backends/scenarios.json");
const ADJUDICATION_FILES = Object.freeze({
  "review-run.js": __filename,
  "review.js": path.join(SKILLS, "zcode/scripts/review.js"),
  "review-v1.schema.json": path.join(SKILLS, "zcode/references/review-v1.schema.json"),
});
const PROVENANCE_FILES = Object.freeze({
  "zcode-chat.js": path.join(SKILLS, "zcode/scripts/zcode-chat.js"),
  "mmx-chat.js": path.join(SKILLS, "mmx/scripts/mmx-chat.js"),
  "mmx-profile": path.join(SKILLS, "mmx/profiles/local.json"),
  "scenarios.json": SCENARIOS_FILE,
  "zcode-fake-wrapper.cjs": ZCODE_WRAPPER,
  "mmx-fake-wrapper.cjs": MMX_WRAPPER,
});

const USAGE = "usage: review-run.js doctor [--offline | --runtime [--mmx-bin-dir ABS_DIR]] [--json]\n" +
  "       review-run.js run --backend real --material-kind video|change|plan|content|other --packet FILE --out NEW_DIR [--max-shards 1..32] [--mmx-bin-dir ABS_DIR] [--profile default|video] [--timeout-seconds 1..3570] [--max-tokens N]\n" +
  "           [--require-evidence goal|change] [--timeout-reason TEXT] [--separate-reason TEXT] [--retry-from RUN_DIR --retry-reason TEXT]\n" +
  "           --retry-from inherits --material-kind when omitted\n" +
  "       review-run.js run --backend fixture --scenario NAME [--material-kind video|change|plan|content|other] --packet FILE --out NEW_DIR [--profile default|video] [--timeout-seconds 1..3570] [--timeout-reason TEXT] [--max-tokens N]\n" +
  "       review-run.js validate-mmx --receipt FILE --evidence-ids-file FILE\n" +
  "       review-run.js status --run DIR\n" +
  "       review-run.js verify --run DIR\n" +
  "       review-run.js pack --out PACKET [--facts FILE] [--goal-file FILE] [--patch-file FILE --base SHA --kind KIND [--head SHA]] [--test-log FILE --test-cmd STR --test-exit N]... [--claims-file FILE]";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const sha256File = file => hash(fs.readFileSync(file));
const fail = message => { throw Object.assign(new Error(message), { usage: true }); };
function readJsonFile(file) { return strictJson(fs.readFileSync(file, "utf8")); }
function saveNew(file, bytes, mode = 0o600) { fs.writeFileSync(file, bytes, { flag: "wx", mode }); }

// A provider file can contain credentials. Bound the actual read, and never
// return parser diagnostics, the source path, a file digest or arbitrary JSON.
class SelectionError extends Error {
  constructor(detail) { super(detail); this.detail = detail; }
}

// Why the CLI could not serve the pinned model from this provider, by its own
// rules (zcode-runtime 0.17.1), or null. It would not fail: it would silently
// send the request to another model. What this file cannot show, such as the
// built-in catalogue or the levels a model offers, is checked on the wire.
function targetProblem({ providerConfigRules, modelConfigRules }, id) {
  const builtin = id.startsWith("account:");
  const rule = providerConfigRules.providerRules.find(item => item?.providerId === id);
  if (!rule) return builtin ? null : "provider_missing";
  if (rule.config?.visibility === "hidden") return "provider_hidden";
  // The CLI ignores enabled=false on a built-in account provider.
  if (!builtin && rule.enabled === false) return "provider_disabled";
  const disabled = item => item?.providerId === id && item.modelId === ZCODE_PIN.model_id && item.config?.enabled === false;
  return ["providerModelRules", "manualProviderModelRules"].some(key =>
    Array.isArray(modelConfigRules?.[key]) && modelConfigRules[key].some(disabled)) ? "model_disabled" : null;
}

function readModelSelection(env, providerId) {
  let fd;
  try { fd = fs.openSync(providerConfigPath(env), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) throw new SelectionError("not_found");
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new SelectionError("not_regular_file");
    if (!stat.size) throw new SelectionError("empty");
    if (stat.size > 1024 * 1024) throw new SelectionError("too_large");
    const bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new SelectionError("changed_during_read");
      offset += count;
    }
    if (fs.fstatSync(fd).size !== stat.size) throw new SelectionError("changed_during_read");
    let text, file;
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new SelectionError("invalid_utf8"); }
    try { file = strictJson(text); }
    catch { throw new SelectionError("invalid_json"); }
    if (file?.schemaVersion !== 1 || !Array.isArray(file.config?.providerConfigRules?.providerRules)) throw new SelectionError("invalid_selection");
    const problem = targetProblem(file.config, providerId), selection = file.config.defaultModelSelection;
    // The CLI treats the default selection as optional. A malformed one is not.
    if (selection === undefined) return { problem, provider_id: null, model_id: null, reasoning_level: null };
    const field = value => {
      if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) throw new SelectionError("invalid_selection");
      return value;
    };
    const options = selection?.options;
    if (options !== undefined && (!options || typeof options !== "object" || Array.isArray(options))) {
      throw new SelectionError("invalid_selection");
    }
    return { problem, provider_id: field(selection?.providerId), model_id: field(selection?.modelId),
      reasoning_level: options?.reasoningLevel == null ? null : field(options.reasoningLevel) };
  } finally { fs.closeSync(fd); }
}

function selectionRemediation(category) {
  const step = {
    provider_id_invalid: "Set ZCODE_REVIEW_PROVIDER_ID to a provider ID such as bigmodel-api, or unset it.",
    provider_missing: "Add the review provider in ZCode, or name another one in ZCODE_REVIEW_PROVIDER_ID.",
    provider_hidden: "Make the review provider visible in ZCode.",
    provider_disabled: "Enable the review provider in ZCode.",
    model_disabled: "Enable GLM-5.4 for the review provider in ZCode.",
    not_found: "Check ZCODE_PERSONAL_PROVIDER_CONFIG_FILE or ZCODE_DATA_BASE_DIR and configure ZCode.",
    permission_denied: "Check read access for the account running ZCode.",
    io_error: "Check storage availability and retry after the file is stable.",
    changed_during_read: "Wait for the configuration update to finish.",
    not_regular_file: "Point ZCODE_PERSONAL_PROVIDER_CONFIG_FILE at a regular file.",
  }[category] ?? "Restore a nonempty UTF-8 JSON configuration up to 1 MiB that ZCode itself accepts.";
  return [step, "Recheck with review-run.js doctor --runtime --json."];
}

// The host default is recorded for reference only, in allowlisted shapes. Anything else,
// including a credential pasted into the wrong field, is recorded as "unlisted".
const OBSERVED_SELECTION = Object.freeze({
  provider_id: value => value.length <= 32 && /^[a-z]+(?:-[a-z]+){0,3}$/.test(value),
  model_id: value => /^GLM-\d{1,2}(?:\.\d{1,2})?(?:-[A-Za-z]{1,16}){0,2}$/.test(value),
  reasoning_level: value => ["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(value),
});

function checkZcodeDefaultModel(env, providerId = reviewProviderId()) {
  const effective = { provider_id: providerId, ...ZCODE_PIN };
  const host_default = { source: env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ? "env" : "default",
    provider_id: null, model_id: null, reasoning_level: null };
  const check = { name: "zcode:default_model", ok: false, mode: "pinned_override", effective, host_default };
  const refused = (reason, detail) => ({ ...check, reason, detail, remediation: selectionRemediation(detail) });
  if (!providerId) return refused("zcode_target_provider_unavailable", "provider_id_invalid");
  let raw;
  try { raw = readModelSelection(env, providerId); }
  catch (error) {
    // Classify by type or errno only: system messages can carry the configuration path.
    return refused("zcode_model_selection_unreadable", error instanceof SelectionError ? error.detail :
      ["EACCES", "EPERM"].includes(error?.code) ? "permission_denied" : "io_error");
  }
  for (const [key, listed] of Object.entries(OBSERVED_SELECTION)) {
    if (raw[key] !== null) host_default[key] = listed(raw[key]) ? raw[key] : "unlisted";
  }
  if (raw.problem) return refused("zcode_target_provider_unavailable", raw.problem);
  return { ...check, ok: true, override_active: Object.keys(effective).some(key => raw[key] !== effective[key]) };
}

// A preflight refusal carries only fields that may be written to preflight.json.
class PreflightError extends Error {
  constructor(fields) {
    super(fields.reason);
    for (const key of ["side", "reason", "detail", "effective", "host_default", "remediation", "failed_checks"]) {
      if (fields[key] !== undefined) this[key] = fields[key];
    }
  }
}

function requireModelSelection(env) {
  const check = checkZcodeDefaultModel(env);
  if (!check.ok) throw new PreflightError({ ...check, side: "zcode" });
  const { mode, effective, host_default, override_active } = check;
  return { mode, effective, host_default, override_active, checked_at: new Date().toISOString() };
}

function processStart(pid) {
  if (process.platform === "win32" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const probe = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8", timeout: 2000, env: { LC_ALL: "C" },
  });
  return probe.status === 0 && probe.stdout.trim() ? probe.stdout.trim() : null;
}

function recordRunOwner(out) {
  saveNew(path.join(out, "owner.json"), JSON.stringify({
    pid: process.pid, process_start: processStart(process.pid), started_at: new Date().toISOString(),
  }) + "\n");
}

function readRunStatus(dir, { processStart: probe = processStart } = {}) {
  const manifest = path.join(dir, "record-manifest.json");
  if (fs.existsSync(manifest)) {
    const replay = verifyReviewArchive(dir);
    return { status: replay.integrity === "ok" ? "archived" : "invalid_archive", ...replay };
  }
  const preflight = path.join(dir, "preflight.json");
  if (fs.lstatSync(preflight, { throwIfNoEntry: false })) {
    let record;
    try { record = readJsonFile(preflight); } catch {}
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      return { status: "unreadable", record: "preflight.json", retry_allowed: false };
    }
    return { status: "preflight_failed", reason: record.reason, retry_allowed: false,
      ...(Object.hasOwn(record, "material_kind") ? { material_kind: record.material_kind } : {}) };
  }
  const self = probe(process.pid);
  let owner;
  try { owner = readJsonFile(path.join(dir, "owner.json")); } catch {}
  let status = "terminal_unconfirmed", livenessReason;
  if (self === null) livenessReason = "self_start_unavailable";
  else if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
    if (typeof owner.process_start === "string" && owner.process_start) {
      if (probe(owner.pid) === owner.process_start) status = "running";
    } else if (owner.process_start == null && probe(owner.pid) !== null) {
      livenessReason = "owner_start_unrecorded";
    }
  }
  const partDir = path.join(dir, "parts");
  const parts = fs.existsSync(partDir) ? fs.readdirSync(partDir).filter(name => /^S-\d{4}$/.test(name)).sort()
    .map(name => ({ part: name, ...readRunStatus(path.join(partDir, name, "run"), { processStart: probe }) })) : undefined;
  const sides = Object.fromEntries(["zcode", "mmx"].map(side => {
    let execution;
    let receipt;
    try { execution = readJsonFile(path.join(dir, `${side}-execution.json`)); } catch {}
    try { receipt = readJsonFile(path.join(dir, `${side}-stdout.json`)); } catch {}
    const observed = fs.existsSync(path.join(dir, `${side}-observed-input.json`));
    return [side, {
      state: execution?.state ?? (receipt ? "receipt_saved" : observed ? "input_observed" : "unobserved"),
      receipt_status: receipt?.status ?? null, model: receipt?.model ?? null,
    }];
  }));
  return { ...(livenessReason ? { status: "liveness_unknown", liveness_reason: livenessReason } : { status }),
    started_at: owner?.started_at ?? null,
    ...(parts ? { parts } : { sides }), retry_allowed: false };
}

// ---------------------------------------------------------------------------
// packet v1/v2 解析与规范化
// ---------------------------------------------------------------------------

const V1_KEYS = Object.freeze(["facts", "constraints", "assumptions", "uncovered"]);
const V2_KEYS = Object.freeze(["goal", "changes", "execution", "claims", "provenance"]);
const RESERVED_EVIDENCE_IDS = Object.freeze(["GOAL", "DIFFSTAT", "PATCH"]);
const RESERVED_EVIDENCE_PREFIXES = Object.freeze(["AC-", "TEST-", "CLAIM-"]);
const SHA40 = /^[0-9a-f]{40}$/;

function checkV1Common(packet) {
  // 先验类型再迭代：标量 facts 抛 TypeError 会绕过受控的 usage 报错。
  if (packet.facts !== undefined && !Array.isArray(packet.facts)) fail("packet.facts must be an array");
  for (const fact of packet.facts ?? []) {
    if (fact === null || typeof fact !== "object" || Array.isArray(fact)) fail("each fact must be an object");
    // 输入只看键集合；material 渲染时才固定 id、text 的顺序。
    const factKeys = Object.keys(fact).sort();
    if (factKeys.length !== 2 || factKeys[0] !== "id" || factKeys[1] !== "text" ||
        typeof fact.id !== "string" || typeof fact.text !== "string" || !fact.text.trim()) {
      fail("each fact needs exactly an id and a nonempty text");
    }
  }
  if (Array.isArray(packet.facts) && packet.facts.length) validateIds(packet.facts.map(fact => fact.id));
  for (const key of ["constraints", "assumptions", "uncovered"]) {
    if (packet[key] !== undefined &&
        (!Array.isArray(packet[key]) || packet[key].some(value => typeof value !== "string" || !value.trim()))) {
      fail(`packet.${key} must be an array of nonempty strings`);
    }
  }
}

function checkObjectShape(value, keys, where) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(`${where} must be an object`);
  const present = Object.keys(value);
  if (present.some(key => !keys.includes(key))) fail(`${where} allows only ${keys.join(", ")} (and no hand-written stat)`);
}

function checkV2Sections(packet) {
  if (packet.goal !== undefined) {
    checkObjectShape(packet.goal, ["request", "acceptance", "acceptance_scope"], "goal");
    if (Object.hasOwn(packet.goal, "acceptance_scope") && !["whole_document", "per_shard"].includes(packet.goal.acceptance_scope)) {
      fail("goal.acceptance_scope must be whole_document or per_shard");
    }
    if (typeof packet.goal.request !== "string" || !packet.goal.request.trim()) fail("goal.request must be a nonempty string");
    if (!Array.isArray(packet.goal.acceptance) || !packet.goal.acceptance.length ||
        packet.goal.acceptance.some(value => typeof value !== "string" || !value.trim())) {
      fail("goal.acceptance must be a nonempty array of strings");
    }
  }
  if (packet.changes !== undefined) {
    checkObjectShape(packet.changes, ["kind", "base", "head", "patch", "patch_sha256"], "changes");
    if (!["worktree_patch", "commit_range"].includes(packet.changes.kind)) fail("changes.kind must be worktree_patch or commit_range");
    if (!SHA40.test(packet.changes.base ?? "")) fail("changes.base must be a 40-hex SHA");
    if (packet.changes.kind === "commit_range" && !SHA40.test(packet.changes.head ?? "")) fail("commit_range needs a 40-hex changes.head");
    if (packet.changes.kind === "worktree_patch" && packet.changes.head !== undefined) fail("worktree_patch must not carry changes.head");
    if (typeof packet.changes.patch !== "string" || !packet.changes.patch.length) fail("changes.patch must be a nonempty string");
    if (!/^[0-9a-f]{64}$/.test(packet.changes.patch_sha256 ?? "")) fail("changes.patch_sha256 must be 64-hex");
  }
  if (packet.execution !== undefined) {
    checkObjectShape(packet.execution, ["tests"], "execution");
    if (!Array.isArray(packet.execution.tests) || !packet.execution.tests.length) fail("execution.tests must be a nonempty array");
    for (const [index, run] of packet.execution.tests.entries()) {
      const keys = Object.keys(run).sort().join(",");
      if (keys !== "cmd,exit_code,log_bytes,log_sha256,output_tail,source,tail_only") fail(`execution.tests[${index}] has unexpected fields`);
      if (typeof run.cmd !== "string" || !run.cmd.trim()) fail(`execution.tests[${index}].cmd must be a nonempty string`);
      // cmd 会渲染成 material 里的 `cmd=…\nexit_code=…` 多行文本；含 CR/LF 就能在
      // 真正的 exit_code 行前伪造一行，与路径注入同属行格式问题（V7），一律拒收。
      if (/[\r\n]/.test(run.cmd)) fail(`execution.tests[${index}].cmd must not contain CR or LF`);
      if (!Number.isSafeInteger(run.exit_code)) fail(`execution.tests[${index}].exit_code must be an integer`);
      if (run.source !== "host_reported") fail(`execution.tests[${index}].source must be "host_reported"`);
      if (!Number.isSafeInteger(run.log_bytes) || run.log_bytes < 0) fail(`execution.tests[${index}].log_bytes must be a nonnegative integer`);
      if (!/^[0-9a-f]{64}$/.test(run.log_sha256 ?? "")) fail(`execution.tests[${index}].log_sha256 must be 64-hex`);
      if (run.tail_only !== true) fail(`execution.tests[${index}].tail_only must be true`);
      if (typeof run.output_tail !== "string") fail(`execution.tests[${index}].output_tail must be a string`);
    }
  }
  if (packet.claims !== undefined) {
    if (!Array.isArray(packet.claims) || packet.claims.some(value => typeof value !== "string" || !value.trim())) {
      fail("claims must be an array of nonempty strings");
    }
  }
  if (packet.provenance !== undefined) {
    checkObjectShape(packet.provenance, ["generated_by", "packet_version"], "provenance");
    if (packet.provenance.generated_by !== "review-run pack" || packet.provenance.packet_version !== 2) {
      fail('provenance only allows {generated_by: "review-run pack", packet_version: 2}');
    }
  }
}

function packetFrom(raw) {
  const packet = strictJson(raw);
  if (packet === null || typeof packet !== "object" || Array.isArray(packet)) fail("packet must be a JSON object");
  const keys = Object.keys(packet);
  const v2 = V2_KEYS.some(key => key in packet);
  if (v2) {
    if (keys.some(key => !V1_KEYS.includes(key) && !V2_KEYS.includes(key))) {
      fail(`packet allows only ${[...V1_KEYS, ...V2_KEYS].join(", ")} at the top level`);
    }
    checkV1Common(packet);
    checkV2Sections(packet);
    // 空 claims 不算证据（claims:[] 的包仍须有其他段或 facts）。
    const derived = (packet.facts?.length ? 1 : 0) + V2_KEYS.filter(key => packet[key] !== undefined && key !== "provenance" && (key !== "claims" || packet.claims.length)).length;
    if (!derived) fail("a v2 packet needs at least one item of evidence (facts or a v2 section)");
    return packet;
  }
  if (keys.some(key => !V1_KEYS.includes(key))) fail(`packet allows only ${V1_KEYS.join(", ")} at the top level`);
  if (!Array.isArray(packet.facts) || !packet.facts.length) fail("packet.facts must be a nonempty array");
  checkV1Common(packet);
  return packet;
}

// ---------------------------------------------------------------------------
// 统一补丁解析与 DIFFSTAT
// ---------------------------------------------------------------------------

// 引号路径 token 的解码：去引号并解 git 的转义（含 \NNN 八进制字节，聚合成字节
// 后 fatal UTF-8 解码——core.quotePath=true 时非 ASCII 路径就是这种形式）。转义
// 聚合出的字节不是合法 UTF-8 时抛错：名字不能无损表示就整份补丁拒收（W1b），
// 与补丁本身不是合法 UTF-8 时的处理相同，与 core.quotePath 的取值无关。
function decodePathToken(token) {
  if (!token.startsWith('"')) return token;
  const parts = [];
  const text = token.slice(1, -1);
  // git quote_c_style 的完整转义表：\a \b \f \n \r \t \v \" \\ 与 \NNN 八进制。
  const simpleEscapes = { a: "\x07", b: "\x08", f: "\x0c", n: "\n", r: "\r", t: "\t", v: "\x0b", '"': '"', "\\": "\\" };
  let i = 0;
  while (i < text.length) {
    const code = text.codePointAt(i);
    if (code === 0x5c) { // 反斜杠转义
      const octal = text.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(octal)) { parts.push(Buffer.from([parseInt(octal, 8)])); i += 4; continue; }
      const next = text.codePointAt(i + 1);
      if (next === undefined) { parts.push(Buffer.from("\\", "utf8")); i += 1; continue; } // 行尾孤立反斜杠原样保留
      const name = String.fromCodePoint(next);
      parts.push(Buffer.from(simpleEscapes[name] ?? name, "utf8"));
      i += 1 + (next > 0xffff ? 2 : 1);
    } else {
      // 按 code point 前进（W1）：core.quotePath=false 下引号串里是原始的多字节
      // 字符，代理对必须整体一次转 UTF-8，逐 code unit 转会拆成替换字符。
      parts.push(Buffer.from(String.fromCodePoint(code), "utf8"));
      i += code > 0xffff ? 2 : 1;
    }
  }
  // 聚合出的字节必须能无损解码：失败即整份补丁拒收（W1b）。ignoreBOM：rename to /
  // copy to 行的名字不带 a/、b/ 前缀，名字以 U+FEFF 开头时它就在首位，默认解码会
  // 把它当 BOM 吞掉，与 git 不一致（Y1）。
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts)); }
  catch { throw new Error(`quoted path is not valid UTF-8; patches must be losslessly representable: ${token.slice(0, 40)}`); }
}

// 前缀只认 git 默认的 a/、b/：diff.mnemonicPrefix（c/ i/）、diff.noprefix（裸名）
// 等生成的补丁一律整份拒收，不静默把前缀当路径的一部分（X3）。
const PREFIX_HINT = "the patch must use git's default a/ and b/ prefixes (regenerate with --src-prefix=a/ --dst-prefix=b/; diff.mnemonicPrefix and diff.noprefix patches are rejected)";

// diff --git 头一侧的名字：引号形式按解码后的文本判前缀，再去掉前缀本身。
function headerSideName(token, prefix, line) {
  const name = decodePathToken(token);
  if (!name.startsWith(prefix + "/")) throw new Error(`diff --git header: ${PREFIX_HINT}: ${line.slice(0, 60)}`);
  return name.slice(2);
}

// diff --git 头只用来给出“默认名字”（git apply 的做法）：两侧都能解析、前缀是
// 默认的 a/、b/ 且去掉前缀后相同，才给出名字；两侧不同或无法对齐（改名、复制
// 段）不报错，路径以 rename to / copy to（或非 /dev/null 的 +++ 行）为准，整段
// 结束仍没有路径才在 parsePatch 里报错。两侧可各自是引号形式或裸形式——改名头
// 一侧带引号、一侧不带是 git 的正常输出（X2），不得拒收。返回 null 表示头本身
// 无法切成两半。
function diffGitPath(line) {
  const body = line.slice("diff --git ".length);
  const firstQuoted = body.match(/^("(?:[^"\\]|\\.)*")/);
  const lastQuoted = body.match(/("(?:[^"\\]|\\.)*")$/);
  if (firstQuoted && lastQuoted && lastQuoted.index > firstQuoted.index) {
    // 两侧都是引号形式："a/…" "b/…"（两个 token 文本可能相同，按位置区分）。
    const between = body.slice(firstQuoted[1].length, body.length - lastQuoted[1].length);
    if (!/^\s+$/.test(between)) return null; // 两个引号 token 之外还有内容：无法解析
    const oldSide = headerSideName(firstQuoted[1], "a", line);
    const newSide = headerSideName(lastQuoted[1], "b", line);
    return { name: oldSide === newSide ? oldSide : null };
  }
  if (firstQuoted) {
    // 旧侧引号、新侧裸："a/…" b/…（从需要加引号的名字改名为普通名，X2）。
    // 新名以 b/ 开头，剥掉分隔空白不会吃掉名字自身的首空格。
    const neu = body.slice(firstQuoted[1].length).replace(/^\s+/, "");
    if (!neu || neu.startsWith('"')) return null; // 新侧缺失或引号不完整
    const oldSide = headerSideName(firstQuoted[1], "a", line);
    const newSide = headerSideName(neu, "b", line);
    return { name: oldSide === newSide ? oldSide : null };
  }
  if (lastQuoted) {
    // 旧侧裸、新侧引号：a/… "b/…"（普通名改名为需要加引号的名字，X2 反方向）。
    const old = body.slice(0, lastQuoted.index).replace(/\s+$/, "");
    if (!old) return null; // 旧侧缺失
    const oldSide = headerSideName(old, "a", line);
    const newSide = headerSideName(lastQuoted[1], "b", line);
    return { name: oldSide === newSide ? oldSide : null };
  }
  // 两侧裸形式：非改名/复制段 a/、b/ 两半完全相等，据此切分（git 不给空格加
  // 引号，"doc x.md" 这类路径只有这一半信息）；两半不等的段从后往前找第一个
  // 旧侧 a/、新侧 b/ 的切分（新名不带空格时即正确切分），两半不同就不给默认
  // 名字。任何切分都凑不出 a/、b/ 时是 mnemonic/noprefix 之类的非默认前缀，
  // 拒收（X3）；一个空格都没有则是畸形头。
  if (!body.includes(" ")) return null;
  for (let at = body.indexOf(" "); at > 0; at = body.indexOf(" ", at + 1)) {
    const left = body.slice(0, at);
    const right = body.slice(at + 1);
    if (left.startsWith("a/") && right.startsWith("b/") && left.slice(2) === right.slice(2)) {
      return { name: left.slice(2) };
    }
  }
  for (let at = body.lastIndexOf(" "); at > 0; at = body.lastIndexOf(" ", at - 1)) {
    const left = body.slice(0, at);
    const right = body.slice(at + 1);
    if (left.startsWith("a/") && right.startsWith("b/")) return { name: null };
  }
  throw new Error(`diff --git header: ${PREFIX_HINT}: ${line.slice(0, 60)}`);
}

// git base85 数据行：首字符表字节数（'A'-'Z' = 1..26，'a'-'z' = 27..52，每行最多
// 52 字节），其余字符属于 git base85 字符集；每 4 字节编 5 字符，故 body 长度恒为
// ceil(bytes/4)*5。行长校验偏严只会误拒、不会放行注入。
const B85_BODY = /^[0-9A-Za-z!#$%&()*+\-;<=>?@^_`{|}~]+$/;
function isBinaryDataLine(line) {
  const c = line.charCodeAt(0);
  const bytes = c >= 65 && c <= 90 ? c - 64 : c >= 97 && c <= 122 ? c - 70 : 0;
  if (!bytes) return false;
  const body = line.slice(1);
  return B85_BODY.test(body) && body.length === Math.ceil(bytes / 4) * 5;
}

// 解析 git unified diff，返回 [{path, additions, deletions, mode_only, binary}]。
// hunk 声明的行数与实际不符视为无法解析。
function parsePatch(patchText) {
  if (typeof patchText !== "string" || !patchText.length) throw new Error("empty patch");
  // CRLF 检出的补丁在解析层归一为 LF（sha256 仍按原始字节计算）。
  const lines = patchText.split("\n").map(line => line.replace(/\r$/, ""));
  if (lines.at(-1) === "") lines.pop();
  if (!lines.some(line => line.startsWith("diff --git "))) throw new Error("not a git diff");
  const files = [];
  let current = null;
  let hunk = null;
  let sawTextHunk = false;    // 本文件段是否已出现 @@ 文本 hunk；与任一二进制标记互斥（V1）
  let binarySkipping = false; // GIT binary patch 段：literal/delta 头 + base85 数据行 + 空行之外一律报错
  let binaryHunks = 0;        // 每段最多两个 hunk（正向 + 反向）
  let binaryHunkOpen = false; // 头之后、结束空行之前
  const finishHunk = () => {
    if (!hunk) return;
    if (hunk.old !== 0 || hunk.neu !== 0) throw new Error(`hunk line count mismatch near ${hunk.header}`);
    hunk = null;
  };
  // 二进制段的段尾检查（V3/K5）：每个 hunk 必须以空行闭合；GIT binary patch 之后
  // 至少要有一个 literal/delta hunk。diff --git 与补丁结尾两处都会经过这里。
  const finishBinarySection = () => {
    if (!binarySkipping) return;
    if (binaryHunkOpen) throw new Error("binary hunk is not closed by a blank line before the section ends");
    if (binaryHunks === 0) throw new Error("GIT binary patch has no literal/delta hunk");
  };
  // 段尾检查（X2 改造的另一面）：改名/复制段的头不给默认名字，路径由 rename to /
  // copy to（或非 /dev/null 的 +++ 行）给出；整段结束仍没有路径说明补丁不完整。
  const finishFileSection = () => {
    if (current && current.path === null) throw new Error(`file section ends without a usable path (rename/copy headers need rename to/copy to): ${current.header}`);
  };
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      finishHunk();
      finishBinarySection();
      finishFileSection();
      binarySkipping = false; binaryHunks = 0; binaryHunkOpen = false;
      sawTextHunk = false;
      const header = diffGitPath(line);
      if (!header) throw new Error(`unparseable diff header: ${line.slice(0, 60)}`);
      current = { path: header.name, header: line.slice(0, 60), renameFrom: null, renameTo: null, additions: 0, deletions: 0, sawModeLine: false, mode_only: false, binary: false };
      files.push(current);
      continue;
    }
    if (binarySkipping) {
      // 二进制段失败即关闭：只接受 literal/delta 头、base85 数据行和空行，
      // 其余任何行（含夹带的文本 diff）都报错，不再静默跳过。
      if (line === "") { binaryHunkOpen = false; continue; }
      if (/^(?:literal|delta) \d+$/.test(line)) {
        if (binaryHunkOpen || ++binaryHunks > 2) throw new Error(`unparseable binary patch line: ${JSON.stringify(line.slice(0, 40))}`);
        binaryHunkOpen = true;
        continue;
      }
      if (binaryHunkOpen && isBinaryDataLine(line)) continue;
      throw new Error(`unparseable binary patch line: ${JSON.stringify(line.slice(0, 40))}`);
    }
    if (line === "GIT binary patch") {
      // 同一文件段内文本与二进制互斥（V1）：已出现过文本 hunk 再遇二进制标记，
      // 说明这份补丁把文本改动藏进了二进制段（git 应用前者、统计后者），一律拒收。
      if (sawTextHunk) throw new Error(`binary marker after text hunks in the same file section: ${JSON.stringify(line.slice(0, 40))}`);
      finishHunk();
      if (!current) throw new Error("GIT binary patch before any file header");
      if (current.binary) throw new Error(`duplicate binary marker in the same file section: ${JSON.stringify(line.slice(0, 40))}`);
      // --binary 补丁：literal/delta 头与 base85 数据行；增删记 0。
      current.binary = true;
      binarySkipping = true; binaryHunks = 0; binaryHunkOpen = false;
      continue;
    }
    if (line.startsWith("@@ ")) {
      // 互斥的另一方向（V1）：已有任一二进制标记（GIT binary patch 或 Binary files
      // … differ）之后再出现文本 hunk，git 自身会拒收这类补丁，这里同样报错。
      if (current && current.binary) throw new Error(`text hunk after a binary marker in the same file section: ${JSON.stringify(line.slice(0, 40))}`);
      finishHunk();
      if (!current) throw new Error("hunk before any file header");
      const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (!match) throw new Error(`unparseable hunk header: ${line.slice(0, 40)}`);
      // '-' 行只消耗旧侧槽位，'+' 只消耗新侧；' ' 两侧都消耗。
      hunk = { header: line.slice(0, 40), old: match[2] === undefined ? 1 : Number(match[2]), neu: match[4] === undefined ? 1 : Number(match[4]) };
      sawTextHunk = true;
      continue;
    }
    // hunk 活跃时内容行优先：被删内容 "-- x" 的 diff 行是 "--- x"、被增 "++ y"
    // 是 "+++ y"，必须按 hunk 内容计数，绝不能当成文件头。
    if (hunk) {
      if (line.startsWith("+")) { current.additions++; hunk.neu--; }
      else if (line.startsWith("-")) { current.deletions++; hunk.old--; }
      else if (line.startsWith(" ")) { hunk.old--; hunk.neu--; }
      else if (line.startsWith("\\")) { /* "\ No newline at end of file" 不计行数 */ }
      else throw new Error(`unparseable hunk content: ${JSON.stringify(line.slice(0, 40))}`);
      continue;
    }
    if (current && (line.startsWith("old mode ") || line.startsWith("new mode "))) { current.sawModeLine = true; continue; }
    if (current && (line.startsWith("rename from ") || line.startsWith("copy from "))) {
      // 改名/复制的源名（不带前缀）。随后若有 --- 行，它必须正好是 a/ 加这个名字（Z1）。
      current.renameFrom = decodePathToken(line.slice(line.startsWith("rename from ") ? 12 : 10));
      continue;
    }
    if (current && (line.startsWith("rename to ") || line.startsWith("copy to "))) {
      // 改名/复制的目标路径以这两行为准（这两行不带 a/、b/ 前缀）。真实 git 输出
      // 这两行行尾没有 tab，名字里的首尾空格是路径的一部分，不做任何裁剪；引号
      // 形式交给 decodePathToken。随后若有 +++ 行，它必须正好是 b/ 加这个名字（Z1）。
      current.path = decodePathToken(line.slice(line.startsWith("rename to ") ? 10 : 8));
      current.renameTo = current.path;
      continue;
    }
    if (current && line.startsWith("Binary files ") && line.includes(" differ")) {
      // 只当二进制标记（互斥与重复检查不变），不从这一行取路径：它对
      // a/(.*) and b/(.*) 的贪婪匹配在路径含 " and b/" 时切错（X1），且文件头、
      // rename to / copy to、+++ 行已给出正确路径，git apply 也不从这一行取名字。
      if (current.binary) throw new Error(`duplicate binary marker in the same file section: ${JSON.stringify(line.slice(0, 40))}`);
      current.binary = true;
      continue;
    }
    // 路径统一不带 a/、b/ 前缀，与 git diff --stat 的口径一致。
    if (current && line.startsWith("--- ")) {
      // --- 行不取路径，但非 /dev/null 时必须带 git 默认的 a/ 前缀（X3）。
      const oldName = decodePathToken(line.slice(4).replace(/\t$/, ""));
      if (oldName !== "/dev/null" && !oldName.startsWith("a/")) throw new Error(`--- line: ${PREFIX_HINT}: ${line.slice(0, 60)}`);
      // 改名/复制段（Z1）：--- 必须正好是 a/ 加 rename from / copy from 的名字，/dev/null
      // 也算不一致（git apply 同样核对）。diff.noprefix 下把 a/ 目录里的文件改名或复制
      // 到 b/ 目录并修改内容，头与 ---/+++ 的前缀都像默认前缀，只有这里露出不一致。
      if (current.renameFrom !== null && oldName !== `a/${current.renameFrom}`) throw new Error(`--- line does not match rename from/copy from; ${PREFIX_HINT}: ${line.slice(0, 60)}`);
      continue;
    }
    if (current && line.startsWith("+++ ")) {
      // git 只在 ---/+++ 行的名字含空格时给行尾追加一个 \t（GNU patch 兼容标记），
      // 名字本身的首尾空格必须保留：只去掉这一个 \t，不做 trim。名字里含 tab 时
      // git 必然走引号形式（\t 在引号内转义），裸行尾 tab 只能是 git 追加的标记。
      // 非 /dev/null 时必须带 git 默认的 b/ 前缀（X3）。
      const name = decodePathToken(line.slice(4).replace(/\t$/, ""));
      // 改名/复制段（Z1）：+++ 必须正好是 b/ 加 rename to / copy to 的名字，/dev/null
      // 也算不一致；不一致即拒收，不再用 +++ 的名字覆盖目标路径。
      if (current.renameTo !== null && name !== `b/${current.renameTo}`) throw new Error(`+++ line does not match rename to/copy to; ${PREFIX_HINT}: ${line.slice(0, 60)}`);
      if (name !== "/dev/null") {
        if (!name.startsWith("b/")) throw new Error(`+++ line: ${PREFIX_HINT}: ${line.slice(0, 60)}`);
        current.path = name.slice(2);
      }
      continue;
    }
    if (current && ["rename ", "copy ", "rename from", "rename to", "copy from", "copy to", "old mode", "new mode", "similarity", "dissimilarity", "index ", "new file", "deleted file", "--- ", "+++ "].some(prefix => line.startsWith(prefix))) continue;
    // 文件头之外、hunk 之外的行不允许出现。
    if (current && line.length) throw new Error(`unparseable patch line: ${JSON.stringify(line.slice(0, 40))}`);
  }
  finishHunk();
  finishBinarySection();
  finishFileSection();
  if (!files.length) throw new Error("no file sections");
  // 只改权限模式的文件才记 mode_only：出现 mode 行但又有内容 hunk 的文件按内容统计。
  for (const file of files) file.mode_only = file.sawModeLine && file.additions === 0 && file.deletions === 0 && !file.binary;
  return files;
}

// DIFFSTAT 路径的引号与转义规则，与 `git -c core.quotePath=false diff --numstat`
// 的路径字段逐字一致（V2）：路径含 "、\、C0 控制字符（0x00–0x1F）或 DEL（0x7F）
// 时整个路径加双引号输出，\a \b \t \n \v \f \r \" \\ 用对应命名转义，其余控制
// 字符用三位八进制 \NNN；不含这些字符的路径照旧原样输出（含空格、首尾空格、
// 中文等非 ASCII）。这样不加引号的行永远不会以 " 开头，一个文件永远只占一行，
// 路径字段无法伪造行边界。parsePatch 返回的 path 仍是解码后的原始名字，与
// numstat -z 一致。
const DIFFSTAT_NAMED_ESCAPES = Object.freeze({
  0x07: "\\a", 0x08: "\\b", 0x09: "\\t", 0x0a: "\\n", 0x0b: "\\v", 0x0c: "\\f", 0x0d: "\\r", 0x22: '\\"', 0x5c: "\\\\",
});
function quoteDiffstatPath(name) {
  let needsQuoting = false;
  for (const ch of name) {
    const code = ch.codePointAt(0);
    if (code === 0x22 || code === 0x5c || code < 0x20 || code === 0x7f) { needsQuoting = true; break; }
  }
  if (!needsQuoting) return name;
  let out = '"';
  for (const ch of name) {
    const code = ch.codePointAt(0);
    if (DIFFSTAT_NAMED_ESCAPES[code] !== undefined) out += DIFFSTAT_NAMED_ESCAPES[code];
    else if (code < 0x20 || code === 0x7f) out += "\\" + code.toString(8).padStart(3, "0");
    else out += ch;
  }
  return out + '"';
}

// DIFFSTAT：首行 kind/base/[head]/patch_sha256，之后每文件一行 路径<TAB>+增<TAB>-删，
// 按路径的 **UTF-8 字节序**排序——名字必须是合法 UTF-8（decodePathToken 保证），
// 合法 UTF-8 的 UTF-8 字节就是原始字节，故行序与 git numstat 一致；只统计 hunk
// 里的增删行；二进制或只改模式的增删记 0。
// 路径字段经 quoteDiffstatPath 转义，不含引号/转义字符时与原始名字相同。
function diffstatText(changes) {
  const files = parsePatch(changes.patch);
  const header = `kind=${changes.kind} base=${changes.base}${changes.head ? ` head=${changes.head}` : ""} patch_sha256=${changes.patch_sha256}`;
  const rows = files
    .map(file => ({ path: file.path, additions: file.binary || file.mode_only ? 0 : file.additions, deletions: file.binary || file.mode_only ? 0 : file.deletions }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8")))
    .map(file => `${quoteDiffstatPath(file.path)}\t+${file.additions}\t-${file.deletions}`);
  return [header, ...rows].join("\n") + "\n";
}

// run 的复核：补丁 UTF-8 字节的 sha256、可解析性、空补丁与体积上限。
function verifyChanges(changes) {
  const bytes = Buffer.from(changes.patch, "utf8");
  if (!bytes.length) fail("changes.patch is empty");
  if (bytes.length > LIMITS.patchMaxBytes) fail(`changes.patch exceeds ${LIMITS.patchMaxBytes} bytes`);
  if (createHash("sha256").update(bytes).digest("hex") !== changes.patch_sha256) fail("changes.patch_sha256 does not match the patch bytes");
  try { parsePatch(changes.patch); }
  catch (error) { fail(`changes.patch is not parseable: ${String(error?.message ?? error).slice(0, 120)}`); }
}

// ---------------------------------------------------------------------------
// material 组装（v1 与 v2 共用一套校验和规范化）
// ---------------------------------------------------------------------------

// v1 material 布局：facts、constraints、assumptions、uncovered 依次；缺的段不写；
// facts 每项按 id、text。规范字节 = JSON.stringify(obj, null, 2) + "\n"。
// v2 追加有序的 evidence 数组与（若存在）末尾的 provenance；没有 v2 段时
// 输出与 v1 逐字节相同。补丁和日志的正文只在 evidence 里出现一次。
function materialFrom(packet, options = {}) {
  const isV2 = V2_KEYS.some(key => packet[key] !== undefined);
  if (!isV2) {
    const ordered = { facts: packet.facts.map(fact => ({ id: fact.id, text: fact.text })) };
    for (const key of ["constraints", "assumptions", "uncovered"]) {
      if (packet[key] !== undefined) ordered[key] = [...packet[key]];
    }
    return JSON.stringify(ordered, null, 2) + "\n";
  }
  const ordered = {};
  if (packet.facts?.length) ordered.facts = packet.facts.map(fact => ({ id: fact.id, text: fact.text }));
  for (const key of ["constraints", "assumptions", "uncovered"]) {
    if (packet[key] !== undefined) ordered[key] = [...packet[key]];
  }
  const evidence = [];
  if (packet.goal !== undefined) {
    if (Object.hasOwn(packet.goal, "acceptance_scope")) ordered.acceptance_scope = packet.goal.acceptance_scope;
    evidence.push({ id: "GOAL", text: packet.goal.request });
    packet.goal.acceptance.forEach((condition, index) => evidence.push({ id: `AC-${index + 1}`, text: condition }));
  }
  if (packet.changes !== undefined) {
    evidence.push({ id: "DIFFSTAT", text: diffstatText(packet.changes) });
    evidence.push({ id: "PATCH", text: packet.changes.patch });
  }
  if (packet.execution !== undefined) {
    packet.execution.tests.forEach((run, index) => evidence.push({
      id: `TEST-${index + 1}`,
      text: `cmd=${run.cmd}\nexit_code=${run.exit_code}\nsource=${run.source}\nlog_bytes=${run.log_bytes}\nlog_sha256=${run.log_sha256}\ntail_only=${run.tail_only}\noutput_tail=${run.output_tail}`,
    }));
  }
  if (packet.claims !== undefined) {
    packet.claims.forEach((claim, index) => evidence.push({ id: `CLAIM-${index + 1}`, text: claim }));
  }
  if (evidence.length) ordered.evidence = evidence;
  if (packet.provenance !== undefined) ordered.provenance = { generated_by: packet.provenance.generated_by, packet_version: packet.provenance.packet_version };
  const material = JSON.stringify(ordered, null, 2) + "\n";
  if (options.skipLimits !== true && Buffer.byteLength(material, "utf8") > LIMITS.materialMaxBytes) {
    fail(`material exceeds ${LIMITS.materialMaxBytes} bytes; use the batch entry and shard by hand`);
  }
  return material;
}

function evidenceIdsFrom(packet) {
  const isV2 = V2_KEYS.some(key => packet[key] !== undefined);
  const ids = [];
  // 保留名/前缀冲突是 v2 material 布局的约束（派生 ID 会与 facts id 撞车）；
  // v1 包没有派生 ID，沿用 S1 合同：evidencePattern 允许的 id 都合法。
  const factIds = (packet.facts ?? []).map(fact => fact.id);
  if (isV2) {
    for (const id of factIds) {
      if (RESERVED_EVIDENCE_IDS.includes(id) || RESERVED_EVIDENCE_PREFIXES.some(prefix => id.startsWith(prefix))) {
        fail(`fact id ${JSON.stringify(id)} collides with a reserved evidence name or prefix`);
      }
    }
  }
  if (!isV2 || packet.facts?.length) ids.push(...factIds);
  if (isV2) {
    if (packet.goal !== undefined) { ids.push("GOAL"); ids.push(...packet.goal.acceptance.map((_, index) => `AC-${index + 1}`)); }
    if (packet.changes !== undefined) { ids.push("DIFFSTAT", "PATCH"); }
    if (packet.execution !== undefined) ids.push(...packet.execution.tests.map((_, index) => `TEST-${index + 1}`));
    if (packet.claims !== undefined) ids.push(...packet.claims.map((_, index) => `CLAIM-${index + 1}`));
  }
  validateIds(ids);
  return ids;
}

function materialWarnings(packet) {
  const warnings = [];
  if (packet.goal === undefined) warnings.push("no_goal");
  if (packet.changes === undefined) warnings.push("no_changes");
  if (packet.execution === undefined) warnings.push("no_execution");
  if (packet.claims !== undefined && packet.execution === undefined) warnings.push("claims_without_execution");
  return warnings;
}

function buildRunPacket(rawPacketBytes, { forShardPlanning = false } = {}) {
  const packet = packetFrom(new TextDecoder("utf-8", { fatal: true }).decode(rawPacketBytes));
  const isV2 = V2_KEYS.some(key => packet[key] !== undefined);
  if (isV2 && packet.changes !== undefined) verifyChanges(packet.changes);
  const material = materialFrom(packet, { skipLimits: forShardPlanning });
  if (!forShardPlanning && Buffer.byteLength(material, "utf8") > LIMITS.materialMaxBytes) {
    fail(`material exceeds ${LIMITS.materialMaxBytes} bytes; use the batch entry and shard by hand`);
  }
  const ids = evidenceIdsFrom(packet);
  return {
    packet, ids,
    material, materialBytes: Buffer.from(material, "utf8"),
    idsBytes: Buffer.from(JSON.stringify(ids) + "\n", "utf8"),
    prompt: buildPrompt(material, "review", ids),
    warnings: materialWarnings(packet),
  };
}

function validateMaxShards(count) {
  const { MAX_SHARDS } = require("./shard-coverage.js");
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_SHARDS) fail(`--max-shards must be an integer in 1..${MAX_SHARDS}`);
  return count;
}

function planRealReview(bytes, maxShards = 1) {
  validateMaxShards(maxShards);
  const { MAX_MATERIAL_BYTES } = require("./shard-coverage.js");
  if (bytes.length > MAX_MATERIAL_BYTES) fail("real review packet exceeds the 512 KiB planning limit");
  const input = buildRunPacket(bytes, { forShardPlanning: true });
  const promptBytes = Buffer.byteLength(input.prompt, "utf8");
  if (promptBytes <= LIMITS.realAttachmentMaxBytes) return { input, promptBytes, shardCount: 1 };
  if (maxShards === 1) fail(`rendered prompt exceeds ${LIMITS.realAttachmentMaxBytes / 1024} KiB; use --max-shards with an explicit multi-shard budget`);
  const plan = require("./sharded-review.js").prepareShardedReview(bytes, { maxShards });
  return { input, promptBytes, shardCount: plan.shardCount, sharded: true };
}

function verifyReviewArchive(directory) {
  if (["sharded-request.json", "coverage"].some(name => fs.existsSync(path.join(directory, name)))) {
    return loadSibling("zcode-mmx-review/scripts/sharded-review.js").verifyShardedReview(directory);
  }
  return verifyRun(directory);
}

// ---------------------------------------------------------------------------
// 两侧 argv / 环境组装（入口与测试共用同一组函数）
// ---------------------------------------------------------------------------

// ZCode 与 MMX 的参数域不同：ZCode 用 --mode/--evidence-ids-file/--timeout-seconds；
// MMX 用 --timeout/--wrap-timeout/--max-tokens，且从不接收 mode、IDs 或 system 文件。
function assembleInputs({ materialPath, idsPath, promptPath, timeoutSeconds, maxTokens, zcodeOutputDir, realOut }) {
  const zcodeArgv = ["--prompt-file", materialPath, "--mode", "review", "--evidence-ids-file", idsPath, "--timeout-seconds", String(timeoutSeconds)];
  if (zcodeOutputDir) zcodeArgv.push("--output-dir", zcodeOutputDir);
  const mmxMaxTokens = realOut ? Math.min(maxTokens, mmxProfile.max_tokens) : maxTokens;
  const mmxArgv = ["--prompt-file", promptPath, "--timeout", String(timeoutSeconds), "--wrap-timeout", String(timeoutSeconds + MMX_WRAPPER_MARGIN_SECONDS), "--max-tokens", String(mmxMaxTokens)];
  if (realOut) {
    zcodeArgv.push("--observed-input-file", path.join(realOut, "zcode-observed-input.json"), "--max-output-tokens", String(maxTokens));
    const mmxRequestLimit = process.platform === "darwin" ? "3" : "1";
    mmxArgv.push("--observed-input-file", path.join(realOut, "mmx-observed-input.json"),
      "--native-request-limit", mmxRequestLimit);
  }
  const envBase = {};
  for (const key of ["PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL"]) {
    if (process.env[key] !== undefined) envBase[key] = process.env[key];
  }
  return { zcode: { argv: zcodeArgv, env: { ...envBase } }, mmx: { argv: mmxArgv, env: { ...envBase } } };
}

// ---------------------------------------------------------------------------
// 判定：模型族、单方资格、汇总
// ---------------------------------------------------------------------------

// 模型族按前缀判断：glm 或 minimax 开头，后接 -、_、. 或直接结束，不区分大小写。
function family(model) {
  if (typeof model !== "string") return null;
  if (/^glm(?:[-_.]|$)/i.test(model)) return "glm";
  if (/^minimax(?:[-_.]|$)/i.test(model)) return "minimax";
  return null;
}

const CLEANUP_DISQUALIFY = Object.freeze({ null: "cleanup_unconfirmed", false: "cleanup_failed" });

function validNativeAttempts(side, expectedArgs, receipt) {
  const budget = receipt.native_request_budget;
  if (side === "zcode") return budget.limit === 1 && budget.attempts === 1 && budget.model_request_events === 1;

  const position = expectedArgs.indexOf("--native-request-limit");
  const limit = position < 0 ? 1 : Number(expectedArgs[position + 1]);
  const count = budget.attempts;
  if (![1, 2, 3].includes(limit) || budget.limit !== limit || !Number.isInteger(count) || count < 1 || count > limit) return false;
  if (limit === 1) return true;

  const failover = receipt.key_failover;
  if (!Array.isArray(failover?.attempts)) return false;
  if (failover.source === "saved_login") return count === 1 && failover.attempts.length === 0;
  if (failover.source !== "macos_keychain" || failover.attempts.length !== count) return false;
  return failover.attempts.every((attempt, index, attempts) => {
    if (!Number.isInteger(attempt?.key_index) || attempt.key_index < 1 || attempt.key_index > 3 ||
        (index > 0 && attempt.key_index <= attempts[index - 1].key_index) ||
        attempt.wire_max_output_tokens !== budget.wire_max_output_tokens) return false;
    if (index === count - 1) return attempt.cli_exit_code === 0 && attempt.rejection === null;
    const rejection = keySwitchReason(attempt);
    return Number.isInteger(attempt.cli_exit_code) && attempt.cli_exit_code !== 0 &&
      attempt.cli_exit_code !== 130 && rejection !== null && attempt.rejection === rejection;
  });
}

function evaluateSideCore(side, { execution, stdoutBytes, observed, expected }) {
  // 返回 { eligible, gate, reason, model, model_family, material_bound, review, diagnostic }
  const diagnostic = { receipt_status: null, gate: null, text: null };
  const keep = receipt => {
    diagnostic.receipt_status = typeof receipt?.status === "string" ? receipt.status : null;
    diagnostic.text = typeof receipt?.text === "string" ? receipt.text : null;
    try { diagnostic.gate = validateReview(receipt.text, expected.ids).review_gate; } catch { diagnostic.gate = null; }
    const wallMs = Date.parse(execution.ended_at) - Date.parse(execution.started_at);
    const elapsedMs = Number.isFinite(wallMs) && wallMs >= 0 ? wallMs : null;
    diagnostic.details = {
      wrapper_exit_code: execution.exit_code,
      cli_exit_code: Number.isSafeInteger(receipt.exit_code) ? receipt.exit_code : null,
      review_error: typeof receipt.review_error === "string" ? receipt.review_error.slice(0, 300) : null,
      http_status: receipt.provider_failure?.http_status ?? receipt.http_status ?? null,
      provider_error_code: receipt.provider_failure?.provider_error_code ?? null,
      retryable: receipt.provider_failure?.retryable ?? null,
      retry_after_present: receipt.provider_failure?.retry_after_present ?? false,
      retry_after_seconds: receipt.provider_failure?.retry_after_seconds ?? null,
      native_requests: receipt.native_request_budget?.attempts ?? null,
      ...(receipt.key_failover ? { key_failover: receipt.key_failover } : {}),
      request_timeout_seconds: receipt.request_timeout_seconds ?? receipt.timeout_seconds ?? null,
      wrapper_timeout_seconds: receipt.wrapper_timeout_seconds ?? null,
      elapsed_ms: Number.isSafeInteger(receipt.elapsed_ms) && receipt.elapsed_ms >= 0 ? receipt.elapsed_ms : elapsedMs,
      fetch_timeout_guard: receipt.fetch_timeout_guard ?? null,
      transport_diagnostic: receipt.transport_diagnostic ?? null,
      ...(receipt.stream_error_detail ? { stream_error_detail: receipt.stream_error_detail, stream_failure: receipt.stream_failure ?? null } : {}),
    };
  };
  if (execution.state !== "completed") return { eligible: false, gate: null, reason: `execution:${execution.state}`, model: null, model_family: null, material_bound: false, review: null, diagnostic };
  let receipt;
  try {
    receipt = strictJson(stdoutBytes.toString("utf8"));
    if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) throw new Error("not an object");
  } catch { return { eligible: false, gate: null, reason: "invalid_receipt:stdout_not_one_json_object", model: null, model_family: null, material_bound: false, review: null, diagnostic }; }
  keep(receipt);
  // Present only when this invocation pinned a model; older archives have none.
  const pinned = flag => side === "zcode" && expected.argv.includes(flag) ? expected.argv[expected.argv.indexOf(flag) + 1] : undefined;
  if (side === "zcode" && receipt.cli_invoked === false && execution.exit_code !== 0 &&
      ["cli_version_timeout", "cli_version_failed", "cli_version_unreadable", "unsupported_cli"].includes(receipt.status)) {
    return { eligible: false, gate: null, reason: "receipt:" + receipt.status, model: null,
      model_family: null, material_bound: false, review: null, diagnostic };
  }
  if (expected.backend === "real") {
    const budget = receipt.native_request_budget;
    const tokenFlag = side === "zcode" ? "--max-output-tokens" : "--max-tokens";
    const tokenIndex = expected.argv.indexOf(tokenFlag);
    const outputLimit = tokenIndex < 0 ? null : Number(expected.argv[tokenIndex + 1]);
    if (!budget || budget.verified !== true || budget.blocked !== false ||
        !Number.isSafeInteger(outputLimit) || outputLimit < 1 || outputLimit > LIMITS.defaultMaxTokens ||
        budget.output_limit_verified !== true || budget.max_output_tokens !== outputLimit ||
        !expected.nativeEntry || budget.entry_sha256 !== expected.nativeEntry ||
        (pinned("--model") !== undefined && budget.model_override?.wire_model_verified !== true) ||
        (execution.exit_code === 0 && !validNativeAttempts(side, expected.argv, receipt))) {
      return { eligible: false, gate: null, reason: "receipt:native_request_budget", model: null, model_family: null, material_bound: false, review: null, diagnostic };
    }
  }
  // 计划合同要求 wrapper 正常结束且退出码为 0、没有信号；进程级退出码/信号
  // 独立于回执字段检查——stdout 恰好带一份合法回执不能替代进程正常结束。
  // 诊断已保留（keep），便于事后翻查非零退出方到底说了什么。
  if (execution.exit_code !== 0) return { eligible: false, gate: null, reason: `execution:nonzero_exit:${execution.exit_code}`, model: null, model_family: null, material_bound: false, review: null, diagnostic };
  if (execution.signal !== null && execution.signal !== undefined) return { eligible: false, gate: null, reason: `execution:signaled:${execution.signal}`, model: null, model_family: null, material_bound: false, review: null, diagnostic };
  const nonEmpty = value => typeof value === "string" && value.trim();
  if (receipt.cli_invoked !== true || receipt.exit_code !== 0 || receipt.status !== "ok" ||
      receipt.complete !== true || receipt.truncated !== false || !nonEmpty(receipt.text) || !nonEmpty(receipt.model)) {
    return { eligible: false, gate: null, reason: "receipt:common_checks_failed", model: null, model_family: null, material_bound: false, review: null, diagnostic };
  }
  if (side === "zcode") {
    if (receipt.signal !== null) return { eligible: false, gate: null, reason: "receipt:signal", model: null, model_family: null, material_bound: false, review: null, diagnostic };
    if (!nonEmpty(receipt.provider)) return { eligible: false, gate: null, reason: "receipt:provider_empty", model: null, model_family: null, material_bound: false, review: null, diagnostic };
    if (receipt.model_identity_source !== "runtime.model_request") return { eligible: false, gate: null, reason: "receipt:model_identity_source", model: null, model_family: null, material_bound: false, review: null, diagnostic };
    if (receipt.tool_calls !== 0 || receipt.tool_requests !== 0) return { eligible: false, gate: null, reason: "receipt:tool_activity", model: null, model_family: null, material_bound: false, review: null, diagnostic };
    if (!["stop", "end_turn", "stop_sequence"].includes(receipt.stop_reason)) return { eligible: false, gate: null, reason: `receipt:stop_reason:${receipt.stop_reason}`, model: null, model_family: null, material_bound: false, review: null, diagnostic };
    if (!Object.hasOwn(receipt, "cleanup_confirmed") || typeof receipt.cleanup_confirmed !== "boolean") {
      if (receipt.cleanup_confirmed === null || receipt.cleanup_confirmed === false) {
        return { eligible: false, gate: null, reason: `receipt:${CLEANUP_DISQUALIFY[receipt.cleanup_confirmed]}`, model: null, model_family: null, material_bound: false, review: null, diagnostic };
      }
      return { eligible: false, gate: null, reason: "receipt:invalid_receipt:cleanup_confirmed_type", model: null, model_family: null, material_bound: false, review: null, diagnostic };
    }
    if (receipt.cleanup_confirmed !== true) return { eligible: false, gate: null, reason: "receipt:cleanup_failed", model: null, model_family: null, material_bound: false, review: null, diagnostic };
  } else {
    if (receipt.model_identity_source !== "response.model") return { eligible: false, gate: null, reason: "receipt:model_identity_source", model: null, model_family: null, material_bound: false, review: null, diagnostic };
    if (!["end_turn", "stop_sequence"].includes(receipt.stop_reason)) return { eligible: false, gate: null, reason: `receipt:stop_reason:${receipt.stop_reason}`, model: null, model_family: null, material_bound: false, review: null, diagnostic };
  }
  // 回执和内容校验的最后一项：复判 review 与回执声明一致。
  let checked;
  try { checked = validateReview(receipt.text, expected.ids); }
  catch (error) { return { eligible: false, gate: null, reason: `receipt:review_schema:${String(error?.message ?? "").slice(0, 120)}`, model: null, model_family: null, material_bound: false, review: null, diagnostic }; }
  if (side === "zcode" && (receipt.review_gate !== checked.review_gate || JSON.stringify(receipt.review) !== JSON.stringify(checked.review))) {
    return { eligible: false, gate: null, reason: "receipt:review_gate_mismatch", model: null, model_family: null, material_bound: false, review: null, diagnostic };
  }
  // 材料绑定：比内容，不比文件路径。
  if (!observed) return { eligible: false, gate: null, reason: "binding:unobserved", model: null, model_family: null, material_bound: false, review: null, diagnostic };
  try {
    const argvOk = JSON.stringify(observed.argv) === JSON.stringify(expected.argv);
    if (!argvOk) throw new Error("argv differs from the assembled invocation");
    if (expected.backend === "real") {
      const method = side === "zcode" ? "attachment" : "messages-file";
      if (observed.delivery?.method !== method || observed.delivery?.prompt_sha256 !== hash(expected.promptBytes)) {
        throw new Error("native delivery does not match the rendered prompt");
      }
    }
    if (side === "zcode") {
      const material = Buffer.from(observed.prompt_file_b64, "base64");
      const idsBytes = Buffer.from(observed.evidence_ids_file_b64, "base64");
      if (!material.equals(expected.materialBytes)) throw new Error("observed material differs");
      if (!idsBytes.equals(expected.idsBytes)) throw new Error("observed evidence IDs differ");
      const ids = validateIds(strictJson(idsBytes.toString("utf8")));
      if (buildPrompt(material.toString("utf8"), "review", ids) !== expected.prompt) throw new Error("rebuilt prompt differs");
    } else {
      const prompt = Buffer.from(observed.prompt_file_b64, "base64");
      if (!prompt.equals(expected.promptBytes)) throw new Error("observed prompt differs");
    }
  } catch (error) {
    return { eligible: false, gate: null, reason: `binding:${String(error?.message ?? "mismatch").slice(0, 120)}`, model: receipt.model, model_family: family(receipt.model), material_bound: false, review: null, diagnostic };
  }
  if (expected.requiredModel !== undefined && receipt.model !== expected.requiredModel) {
    return { eligible: false, gate: null, reason: "receipt:model_policy_mismatch", model: receipt.model,
      model_family: family(receipt.model), material_bound: true, review: null, diagnostic };
  }
  if (pinned("--model") !== undefined && (receipt.provider !== pinned("--provider") || receipt.model !== pinned("--model") ||
      receipt.requested_reasoning_level !== pinned("--reasoning-level"))) {
    return { eligible: false, gate: null, reason: "receipt:model_override_mismatch", model: receipt.model,
      model_family: family(receipt.model), material_bound: true, review: null, diagnostic };
  }
  return { eligible: true, gate: checked.review_gate, reason: null, model: receipt.model, model_family: family(receipt.model), material_bound: true, review: checked.review, diagnostic };
}

// coverage_declared：只看 summary 第一行的形状。Checked: 开头、"; Not checkable: "
// 恰好出现一次、两侧非空。写 none 合法——这只代表做了声明，不代表覆盖充分，
// 也不参与 gate；无资格的一侧为 null。
function coverageDeclared(summary) {
  if (typeof summary !== "string") return false;
  const firstLine = summary.split("\n", 1)[0];
  if (!firstLine.startsWith("Checked: ")) return false;
  const parts = firstLine.split(/[;；][ \t]*Not checkable:[ \t]*/);
  if (parts.length !== 2) return false;
  return parts[0].slice("Checked: ".length).trim().length > 0 && parts[1].trim().length > 0;
}

// Attribute only observable execution failures. A rejected vote alone says
// nothing about which layer failed. Keep this separate from vote eligibility.
// Layers: wrapper (entry-side wrapper process), cli (native CLI), proxy (the
// observed network path between CLI and provider), provider; null when the
// side was cancelled or never started. at_seconds is floored from the receipt
// elapsed time, else the entry's wall time, else null.
function sideFailure(side, { execution, stdoutBytes }, result) {
  if (result.eligible) return null;
  const wall = Date.parse(execution.ended_at) - Date.parse(execution.started_at);
  const elapsed = result.diagnostic.details?.elapsed_ms ?? wall;
  const at_seconds = Number.isFinite(elapsed) && elapsed >= 0 ? Math.floor(elapsed / 1000) : null;
  const failure = (layer, basis) => ({ side, layer, at_seconds, basis });
  switch (execution.state) {
    case "spawn_error": return failure("wrapper", "spawn_error");
    case "not_started": return { side, layer: null, at_seconds: null, basis: "not_started" };
    case "cancelled": return failure(null, "cancelled");
    case "timed_out": return failure("wrapper", "parent_deadline");
  }
  // Only a single strictly parsed JSON object reaches keep() in the judge.
  if (!result.diagnostic.details) return failure("wrapper", "invalid_receipt");
  const receipt = strictJson(stdoutBytes.toString("utf8"));
  const stage = receipt.transport_diagnostic?.stage;
  if (stage === "wrapper") return failure("wrapper", "wrapper_deadline");
  if (receipt.provider_failure?.http_status >= 400 || Number.isInteger(receipt.provider_failure?.provider_error_code) ||
      receipt.http_status >= 400 || receipt.status === "quota_error") return failure("provider", "provider_failure");
  if (["connect", "await_response_headers", "read_response_body"].includes(stage) || receipt.stream_error_detail) {
    return failure("proxy", "transport");
  }
  if (receipt.cli_invoked === false) return failure("wrapper", "cli_not_invoked");
  if (receipt.status === "timeout") return failure("cli", "request_timeout");
  if (execution.exit_code !== 0 || execution.signal != null || receipt.exit_code !== 0 ||
      (side === "zcode" && receipt.signal != null) || receipt.status !== "ok") return failure("cli", "cli_exit");
  if (receipt.truncated !== false || receipt.complete !== true) return failure("provider", "output_truncated");
  return null;
}

function evaluateSide(side, details) {
  const result = evaluateSideCore(side, details);
  result.coverage_declared = result.review ? coverageDeclared(result.review.summary) : null;
  result.failure = sideFailure(side, details, result);
  return result;
}

function tally({ cancelled, sides }) {
  const [zcode, mmx] = [sides.zcode, sides.mmx];
  const familiesKnown = [zcode, mmx].every(side => side.eligible && side.model_family);
  const independent = familiesKnown && zcode.model_family !== mmx.model_family;
  const roundStatus = !cancelled && zcode.eligible && mmx.eligible && independent ? "COMPLETED" : "NOT_EVALUATED";
  const votes = [zcode, mmx].filter(side => side.eligible);
  let gate = "NOT_EVALUATED";
  if (cancelled) gate = "NOT_EVALUATED";
  else if (votes.some(side => side.gate === "FAIL")) gate = "FAIL";
  else if (roundStatus === "COMPLETED" && votes.length === 2 && votes.every(side => side.gate === "PASS")) gate = "PASS";
  const exitCode = gate === "PASS" ? 0 : gate === "FAIL" ? 1 : 2;
  return { round_status: roundStatus, review_gate: gate, exit_code: exitCode, families_known: familiesKnown, independent };
}

// ---------------------------------------------------------------------------
// fixture 运行
// ---------------------------------------------------------------------------

function checkFixtureFile(file, directory) {
  // realpath 必须在 fixture 目录内、是普通文件且不是符号链接，否则启动次数为 0。
  const real = fs.realpathSync(file);
  const realDir = fs.realpathSync(directory);
  if (path.dirname(real) !== realDir) fail("fixture file must live directly inside tests/fixtures/backends");
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) fail("fixture file must be a regular file, not a link");
  return real;
}

function stopAndAwait(child, graceMs) {
  return new Promise(resolve => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return resolve("already-exited");
    try { child.kill("SIGTERM"); } catch {}
    const force = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, graceMs);
    child.once("close", () => { clearTimeout(force); resolve("terminated"); });
  });
}

// 进程级信号枢纽：process.on（非 once），安装后不再移除——监听保留到记录写完、
// 入口退出为止。活跃 round 通过 ctx 注册进来；信号到达时对每个 ctx 计数：第 1 次
// 走原取消路径（SIGTERM + 宽限升级），第 2 次起立即对尚未 close 的子进程 SIGKILL，
// 然后照常写完记录。无活跃 ctx 时为 no-op——入口在"两侧 close 之后、记录写完
// 之前"收到的信号只被接住，不改任何状态（AC2 迟到信号不记取消）。
const signalHub = { installed: false, rounds: new Set() };

function installSignalHub() {
  if (signalHub.installed) return;
  signalHub.installed = true;
  const onSignal = () => {
    for (const ctx of signalHub.rounds) {
      ctx.signalCount += 1;
      if (ctx.signalCount === 1) {
        ctx.cancelled = true;
        for (const entry of Object.values(ctx.sides)) {
          if (entry && !entry.closeDone) entry.cancelRequested = true;
        }
        ctx.interrupting = Promise.all(Object.values(ctx.sides).filter(entry => entry && entry.child && !entry.closeDone)
          .map(entry => stopAndAwait(entry.child, ctx.cancelGraceMs)));
      } else if (!ctx.real) {
        // 第二次及以后：不再等宽限期，立即 SIGKILL 尚未 close 的子进程，然后照常
        // 写完记录（cancelled、NOT_EVALUATED、退出码 2）。已 spawn_error 或已退出
        // （closeDone=true / exitCode、signalCode 已设）的跳过。
        for (const entry of Object.values(ctx.sides)) {
          if (entry && entry.child && !entry.closeDone &&
              entry.child.exitCode === null && entry.child.signalCode === null) {
            try { entry.child.kill("SIGKILL"); } catch {}
          }
        }
      }
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}

async function runReviewRound(inputs, { out, scenario, argv, envBase, operation, realBackend = null, fakeProcessMs = LIMITS.fakeProcessMs, cancelGraceMs = LIMITS.cancelGraceMs, onSpawn = null, onSideClosed = null }) {
  fs.mkdirSync(path.join(out, "tmp"), { mode: 0o700 });
  const backend = realBackend ? "real" : "fixture";
  const deadlineMs = realBackend ? realBackend.deadlineMs : fakeProcessMs;
  const graceMs = realBackend ? REAL_KILL_GRACE_SECONDS * 1000 : cancelGraceMs;
  const expected = {
    backend,
    materialBytes: inputs.materialBytes,
    idsBytes: inputs.idsBytes,
    ids: inputs.ids,
    prompt: inputs.prompt,
    promptBytes: Buffer.from(inputs.prompt, "utf8"),
  };
  const wrappers = realBackend?.wrappers ?? { zcode: checkFixtureFile(ZCODE_WRAPPER, path.dirname(SCENARIOS_FILE)), mmx: checkFixtureFile(MMX_WRAPPER, path.dirname(SCENARIOS_FILE)) };
  const archiveErrors = [];
  const sides = {};
  // 取消状态机：信号枢纽只同步置 cancelRequested 并终止进程；最终状态在 close
  // 处理完成的那一处统一决定（cancelRequested → cancelled；terminating → timed_out；
  // 其余 completed），不依赖监听器执行顺序。close 已处理完的一侧不受迟到信号影响。
  // onSpawn / onSideClosed 只供测试注入（无 CLI 入口），默认 null 时零行为差异。
  const ctx = { sides, cancelled: false, interrupting: null, signalCount: 0, cancelGraceMs: graceMs, real: Boolean(realBackend) };
  installSignalHub();
  signalHub.rounds.add(ctx);

  const runSide = async side => {
    const entry = { child: null, state: "running", stdout: [], stderr: [], cancelRequested: false, closeDone: false };
    sides[side] = entry;
    const startedAt = new Date().toISOString();
    const argvFull = [...argv[side]];
    const env = realBackend?.env[side] ?? {
      ...envBase,
      TMPDIR: path.join(out, "tmp"), TMP: path.join(out, "tmp"), TEMP: path.join(out, "tmp"),
      REVIEW_SIDE: side, REVIEW_SCENARIO: scenario, REVIEW_RUN_DIR: out,
    };
    entry.envKeys = Object.keys(env).sort();
    try {
      // ZMX_TEST_SPAWN_EXECUTABLE 只供测试注入（如指向不存在的可执行文件，复现
      // 异步 spawn 失败）。不进入子进程 env（env 由固定键组装）、不进入任何记录
      // （execution.argv 记逻辑参数，不含可执行文件）。
      const childExec = realBackend ? process.execPath : (process.env.ZMX_TEST_SPAWN_EXECUTABLE || process.execPath);
      entry.child = spawn(childExec, [wrappers[side], ...argvFull], { env, shell: false, stdio: ["ignore", "pipe", "pipe"] });
      entry.child.stdout.on("data", chunk => entry.stdout.push(chunk));
      entry.child.stderr.on("data", chunk => entry.stderr.push(chunk));
      // 异步 spawn 失败（ENOENT/EACCES 等）不走 try/catch，走 error 事件：记
      // spawn_error 并视为已 close（信号升级路径不会再对它发 SIGKILL）。kill 失败
      // 类的 error（pid 已存在）不动状态机，交给 stopAndAwait 的宽限 SIGKILL。
      entry.child.once("error", () => {
        if (entry.state !== "running") return;
        if (entry.child.pid === undefined) {
          entry.state = "spawn_error";
          entry.closeDone = true;
        }
      });
      if (onSpawn) { try { onSpawn(side, entry.child); } catch {} }
    } catch {
      entry.state = "spawn_error";
      entry.closeDone = true; // 与异步 spawn_error 同一不变量：终态即 closeDone。
    }
    if (entry.state !== "running") {
      return finishSide(side, entry, startedAt, null, null);
    }
    // A per-side duration starting after preflight and child launch, never an absolute timestamp.
    const deadline = setTimeout(() => {
      // 取消之后才到的截止时间不改判：这一侧将由 close 后的取消优先级记 cancelled。
      if (entry.cancelRequested) return;
      if (entry.state === "running") {
        // 进程已自然退出（exitCode/signalCode 已设、close 事件尚未派发）时
        // 不标超时：close 会走正常完成路径。
        if (entry.child.exitCode !== null || entry.child.signalCode !== null) return;
        entry.state = "terminating";
        stopAndAwait(entry.child, graceMs).catch(() => {});
      }
    }, deadlineMs);
    await new Promise(resolve => {
      entry.child.once("close", resolve);
      // 正常情况下 spawn 失败后 close 仍会派发；此兜底仅防其缺席导致挂死。
      entry.child.once("error", () => { if (entry.child.pid === undefined) resolve(); });
    });
    clearTimeout(deadline);
    entry.closeDone = true;
    // Test-only cross-process synchronization: signal only after ZCode's
    // close event has been observed. No provider input or archive receipt
    // is modified, and the flag is absent outside this explicit test mode.
    if (!realBackend && side === "zcode" && process.env.ZMX_TEST_CLOSE_MARKER === "1") {
      fs.writeFileSync(path.join(out, "tmp", "zcode-closed.marker"), "closed\n", { flag: "wx", mode: 0o600 });
    }
    // 单点定态：取消优先于超时，超时优先于正常完成；spawn_error 已是终态，不改写。
    if (entry.state === "running" || entry.state === "terminating") {
      entry.state = entry.cancelRequested ? "cancelled" : entry.state === "terminating" ? "timed_out" : "completed";
    }
    if (onSideClosed) { try { onSideClosed(side, entry); } catch {} }
    // spawn_error 的进程从未启动：Node 会把 ENOENT 的 errno 填进 exitCode（如 -2），
    // 该值不是进程退出码，记录一律置 null。
    const failedToSpawn = entry.state === "spawn_error";
    return finishSide(side, entry, startedAt, failedToSpawn ? null : entry.child.exitCode, failedToSpawn ? null : entry.child.signalCode);
  };

  const finishSide = (side, entry, startedAt, code, signal) => {
    const stdoutBytes = Buffer.concat(entry.stdout.map(chunk => Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    const stderrBytes = Buffer.concat(entry.stderr.map(chunk => Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    if (realBackend) {
      try { archiveSideStreams(out, side, stdoutBytes, stderrBytes); }
      catch (error) { archiveErrors.push(error); }
    }
    // 状态已由 runSide 在 close 后单点决定（或 spawn_error/not_started 路径直接给定）。
    const state = entry.state;
    entry.child = null;
    const observedPath = path.join(out, `${side}-observed-input.json`);
    let observed = null;
    // 取消或超时的假进程也可能在挂起前已写完 observed（hang 场景就是先写再挂起）；
    // 文件存在即算捕获（execution 记其 sha）。内容不是合法 JSON 时降级为空对象，
    // 让绑定检查以不投票收场——不能记 unobserved，那要求文件必须不存在。
    if ((state === "completed" || state === "cancelled" || state === "timed_out") && fs.existsSync(observedPath)) {
      try { observed = readJsonFile(observedPath); } catch { observed = {}; }
      // 合法 JSON 但根不是对象（null/false/0/"" 等 falsey 值）同样降级：
      // 文件存在就必须记 sha，不能落回 unobserved 造成自相矛盾的档案。
      if (observed === null || typeof observed !== "object" || Array.isArray(observed)) observed = {};
    }
    const execution = {
      ...(realBackend ? { backend, wrapper: side + "/scripts/" + side + "-chat.js" } : {}),
      state, exit_code: code, signal: signal ?? null,
      started_at: startedAt, ended_at: new Date().toISOString(),
      stdout_sha256: hash(stdoutBytes), stderr_sha256: hash(stderrBytes),
      observed_input: observed ? sha256File(observedPath) : "unobserved",
      argv: argv[side],
      env_keys: entry.envKeys,
      deadline_ms: deadlineMs,
    };
    if (realBackend) saveNew(path.join(out, `${side}-execution.json`), JSON.stringify(execution, null, 2) + "\n");
    return { side, execution, stdoutBytes, stderrBytes, observed };
  };

  const results = {};
  try {
    const execute = async side => {
      if (ctx.cancelled && !sides[side]) {
        results[side] = finishSide(side, { child: null, state: "not_started", stdout: [], stderr: [], envKeys: [] }, new Date().toISOString(), null, null);
        return;
      }
      results[side] = await runSide(side);
    };
    const reviewSides = ["zcode", "mmx"];
    const settlements = [];
    if (operation?.separate_reason) {
      // Both sides still receive the already-sealed input. Neither reads the other's reply.
      for (const side of reviewSides) settlements.push(...await Promise.allSettled([execute(side)]));
    } else settlements.push(...await Promise.allSettled(reviewSides.map(execute)));
    if (ctx.interrupting) await ctx.interrupting;
    for (const result of settlements) if (result.status === "rejected") throw result.reason;
    if (archiveErrors.length) throw new Error("could not archive wrapper output; inspect original run before retry: " + archiveErrors.map(error => error.code || error.message).join(", "));
  } finally {
    // 监听器本身进程级不卸载；只注销本轮上下文。信号在 round 结束后、记录写完
    // 前到达时由枢纽以 no-op 接住（入口存活、记录照常写出、不记取消）。
    signalHub.rounds.delete(ctx);
  }
  // 取消只在实际作用于某一侧时才记入结果：两侧均已完成后才到达的迟到信号
  // 不产生 cancelled=true，否则 result 与 execution 记录脱节、verify 永远 mismatch。
  const effectiveCancelled = ctx.cancelled &&
    ["zcode", "mmx"].some(side => ["cancelled", "not_started"].includes(results[side].execution.state));
  const evaluated = {};
  for (const side of ["zcode", "mmx"]) {
    evaluated[side] = evaluateSide(side, {
      execution: results[side].execution,
      stdoutBytes: results[side].stdoutBytes,
      observed: results[side].observed,
      expected: { ...expected, argv: argv[side], nativeEntry: realBackend?.nativeEntries[side],
        requiredModel: realBackend ? REAL_MODEL_POLICY[side] : undefined },
    });
  }
  const outcome = tally({ cancelled: effectiveCancelled, sides: evaluated });
  return { cancelled: effectiveCancelled, executions: results, evaluated, outcome };
}

// ---------------------------------------------------------------------------
// 运行目录记录
// ---------------------------------------------------------------------------

const REQUIRED_RECORDS = Object.freeze([
  "packet.json", "material.txt", "evidence-ids.json", "prompt.txt", "request.json",
  "zcode-execution.json", "zcode-stdout.json", "zcode-stderr.log",
  "mmx-execution.json", "mmx-stdout.json", "mmx-stderr.log",
  "result.json",
]);
const ZCODE_RECORDS = ["receipt.json", "launch.json", "progress.json", "stdout.ndjson.gz", "stderr.log", "prompt.txt"]
  .map(name => "zcode-artifacts/" + name);

// Check every component, including links pointing back inside the archive.
function archiveFile(directory, name) {
  let file = directory;
  const parts = name.split("/");
  for (const [i, part] of parts.entries()) {
    if (!/^[A-Za-z0-9_.-]+$/.test(part) || part === "." || part === "..") throw new Error("unsafe record name");
    file = path.join(file, part);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) throw new Error("invalid archive record: " + name);
  }
  if (!fs.realpathSync(file).startsWith(fs.realpathSync(directory) + path.sep)) throw new Error("record escapes the run directory");
  return file;
}

// 输入组必须在两侧 wrapper 启动之前落盘：wrapper 一启动就会读这些文件。
function writeRunInputs(out, { packetBytes, inputs }) {
  saveNew(path.join(out, "packet.json"), packetBytes);
  saveNew(path.join(out, "material.txt"), inputs.materialBytes);
  saveNew(path.join(out, "evidence-ids.json"), inputs.idsBytes);
  saveNew(path.join(out, "prompt.txt"), Buffer.from(inputs.prompt, "utf8"));
}

function writeRunRequest(out, { backend = "fixture", scenario, materialKind, timeoutSeconds, maxTokens, argv, envKeys, nativeEntries, operation, versionProbe }) {
  const provenanceFiles = backend === "real" ? {
    "real-round.js": path.join(__dirname, "real-round.js"),
    "zcode-chat.js": PROVENANCE_FILES["zcode-chat.js"],
    "mmx-chat.js": PROVENANCE_FILES["mmx-chat.js"],
    "mmx-profile": PROVENANCE_FILES["mmx-profile"],
    "zcode-release": path.join(SKILLS, "zcode/.zcode-release.json"),
    "zcode-request-budget": path.join(SKILLS, "zcode/scripts/request-budget.js"),
    "zcode-budget-preload": path.join(SKILLS, "zcode/scripts/request-budget-preload.cjs"),
    "mmx-request-budget": path.join(SKILLS, "mmx/scripts/mmx-native-budget.js"),
    "mmx-message-stream": path.join(SKILLS, "mmx/scripts/mmx-message-stream.js"),
    "mmx-fetch-guard": path.join(SKILLS, "mmx/scripts/fetch-timeout-guard.js"),
    "release-lease.js": path.join(__dirname, "release-lease.js"),
  } : PROVENANCE_FILES;
  // 输入组的摘要从已落盘的归档文件重算，保证记录与字节一致。
  const request = {
    entry_version: ENTRY_VERSION,
    packet_sha256: sha256File(path.join(out, "packet.json")),
    material_sha256: sha256File(path.join(out, "material.txt")),
    evidence_ids_sha256: sha256File(path.join(out, "evidence-ids.json")),
    prompt_sha256: sha256File(path.join(out, "prompt.txt")),
    backend, scenario, timeout_seconds: timeoutSeconds, max_tokens: maxTokens,
    ...(materialKind !== undefined ? { material_kind: materialKind } : {}),
    ...(operation ? { operation } : {}),
    ...(backend === "real" ? { native_entries: nativeEntries, model_policy: REAL_MODEL_POLICY, planning: PLANNING } : {}),
    ...(versionProbe ? { zcode_version_probe: versionProbe } : {}),
    argv,
    // 组装时的基础环境键名（不含 fixture 机制注入的 TMPDIR/TMP/TEMP/REVIEW_*）；
    // 子进程实际键集见 <side>-observed-input.json 的 env_keys。
    env_keys: envKeys,
    adjudication_code: Object.fromEntries(Object.entries(ADJUDICATION_FILES).map(([name, file]) => [name, sha256File(file)])),
    provenance_code: Object.fromEntries(Object.entries(provenanceFiles).map(([name, file]) => [name, sha256File(file)])),
  };
  saveNew(path.join(out, "request.json"), JSON.stringify(request, null, 2) + "\n");
  return request;
}

function archiveSideStreams(out, side, stdoutBytes, stderrBytes) {
  saveNew(path.join(out, `${side}-stdout.json`), stdoutBytes);
  saveNew(path.join(out, `${side}-stderr.log`), stderrBytes);
}

function writeRunRecords(out, { backend = "fixture", scenario, materialKind, timeoutSeconds, maxTokens, argv, envKeys, round, request, operation }) {
  const warnings = materialWarnings(packetFrom(fs.readFileSync(path.join(out, "packet.json"), "utf8")));
  if (backend === "real") {
    const expected = Buffer.from(JSON.stringify(request, null, 2) + "\n", "utf8");
    if (!request || !fs.readFileSync(path.join(out, "request.json")).equals(expected)) {
      throw new Error("pre-dispatch request record is missing or has changed");
    }
  } else {
    writeRunRequest(out, { backend, scenario, materialKind, timeoutSeconds, maxTokens, argv, envKeys, operation });
  }
  for (const side of ["zcode", "mmx"]) {
    const record = round.executions[side];
    if (backend === "real") {
      for (const [name, bytes] of [[`${side}-stdout.json`, record.stdoutBytes], [`${side}-stderr.log`, record.stderrBytes]]) {
        const file = path.join(out, name);
        if (!fs.lstatSync(file).isFile() || !fs.readFileSync(file).equals(bytes)) throw new Error(`closed wrapper stream changed: ${name}`);
      }
    } else {
      archiveSideStreams(out, side, record.stdoutBytes, record.stderrBytes);
    }
    const executionFile = path.join(out, `${side}-execution.json`);
    const executionText = JSON.stringify(record.execution, null, 2) + "\n";
    if (backend === "real") {
      if (fs.readFileSync(executionFile, "utf8") !== executionText) throw new Error(`closed wrapper execution changed: ${side}`);
    } else saveNew(executionFile, executionText);
  }
  const result = {
    entry_version: ENTRY_VERSION,
    backend,
    scenario, timeout_seconds: timeoutSeconds, max_tokens: maxTokens,
    ...(operation ? { operation } : {}),
    ...(backend === "real" ? { model_policy: request.model_policy } : {}),
    cancelled: round.cancelled,
    round_status: round.outcome.round_status,
    review_gate: round.outcome.review_gate,
    review_scope: "submitted_material",
    goal_status: "UNVERIFIED",
    exit_code: round.outcome.exit_code,
    families_known: round.outcome.families_known,
    independent: round.outcome.independent,
    material_warnings: warnings,
    providers: Object.fromEntries(["zcode", "mmx"].map(side => [side, round.evaluated[side]])),
    note: backend === "real"
      ? "backend=real: checkout wrappers; see per-side observations, receipts and execution records"
      : "backend=fixture: served by repository fixtures, not an external review",
    completed_at: new Date().toISOString(),
  };
  saveNew(path.join(out, "result.json"), JSON.stringify(result, null, 2) + "\n");
  const manifest = {};
  const records = [...REQUIRED_RECORDS, "zcode-observed-input.json", "mmx-observed-input.json"];
  if (backend === "real") records.push("zcode-model-selection.json", ...ZCODE_RECORDS);
  for (const name of records) {
    const file = archiveFile(out, name);
    if (name === "zcode-model-selection.json" && !file) throw new Error("missing model selection record");
    if (file) manifest[name] = sha256File(file);
  }
  const header = backend === "real" ? { format: 2, backend } : { format: 1 };
  saveNew(path.join(out, "record-manifest.json"), JSON.stringify({ ...header, files: manifest }, null, 2) + "\n");
  return result;
}

// ---------------------------------------------------------------------------
// verify：只读运行，不跟随外链，不调用任何 wrapper
// ---------------------------------------------------------------------------

function verifyRawStream(directory, listed, problem) {
  const name = "zcode-artifacts/stdout.ndjson.gz";
  const receipt = "zcode-artifacts/receipt.json";
  if (!listed.has(name)) return {};
  try {
    const raw = listed.has(receipt) ? readJsonFile(archiveFile(directory, receipt))?.raw_stdout : null;
    if (listed.has(receipt) && (typeof raw?.complete !== "boolean" || raw.file !== path.basename(name))) {
      problem(receipt + ": missing or invalid raw_stdout");
      return {};
    }
    const { complete, data, compressed_bytes } = readRawStream(archiveFile(directory, name));
    if (!raw?.complete) {
      return { raw_stream: { complete: false, recovered_bytes: data.length, missing_bytes: raw ? raw.bytes - data.length : null } };
    }
    if (!complete || data.length !== raw.bytes || hash(data) !== raw.sha256 || compressed_bytes !== raw.compressed_bytes) {
      problem(name + ": strict decompression failed or stream disagrees with receipt.raw_stdout");
      return {};
    }
    return { raw_stream: { complete: true } };
  } catch { problem(name + ": cannot read stream or receipt"); return {}; }
}

function verifyRun(directory) {
  const problems = [];
  const problem = message => problems.push(message);
  let manifest = null;
  try {
    if (fs.lstatSync(directory).isSymbolicLink()) problem("run directory must not be a symbolic link");
    const manifestPath = path.join(directory, "record-manifest.json");
    // 清单自身同样不得是链接、不得逃出运行目录。
    const manifestStat = fs.lstatSync(manifestPath);
    const runRoot = fs.realpathSync(directory);
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) problem("record-manifest.json is not a regular file");
    else if (!fs.realpathSync(manifestPath).startsWith(runRoot + path.sep)) problem("record-manifest.json escapes the run directory");
    else {
      const raw = fs.readFileSync(manifestPath);
      manifest = strictJson(raw.toString("utf8"));
      if (manifest === null || typeof manifest !== "object" || ![1, 2].includes(manifest.format) || manifest.files === null || typeof manifest.files !== "object" || Array.isArray(manifest.files)) problem("record-manifest.json is malformed");
      if (manifest?.format === 2 && manifest.backend !== "real") problem("format 2 requires backend=real");
      if (manifest?.format === 1 && manifest.backend !== undefined && manifest.backend !== "fixture") problem("format 1 requires a fixture archive");
    }
  } catch { problem("record-manifest.json is missing or not strict JSON"); }
  const listed = new Set(manifest && manifest.files ? Object.keys(manifest.files) : []);
  for (const name of REQUIRED_RECORDS) if (!listed.has(name)) problem(`required record missing from manifest: ${name}`);
  for (const [name, digest] of manifest && manifest.files ? Object.entries(manifest.files) : []) {
    try {
      const file = archiveFile(directory, name);
      if (!file) { problem(`record unreadable: ${name}`); continue; }
      if (sha256File(file) !== digest) problem(`record digest mismatch: ${name}`);
    } catch { problem(`record unreadable: ${name}`); }
  }
  if (problems.length) return { integrity: "corrupt", problems, replay: null, exit_code: 2 };
  const backend = manifest.format === 2 ? "real" : "fixture";
  const stream = backend === "real" ? verifyRawStream(directory, listed, problem) : {};
  const read = name => { try { return fs.readFileSync(path.join(directory, name)); } catch { problem(`cannot read ${name}`); return null; } };
  const executions = {};
  for (const side of ["zcode", "mmx"]) {
    const raw = read(`${side}-execution.json`);
    if (!raw) continue;
    try {
      const execution = strictJson(raw.toString("utf8"));
      if (backend === "real" && (execution?.backend !== "real" || execution.wrapper !== `${side}/scripts/${side}-chat.js`)) {
        problem(`${side}-execution.json: real wrapper identity mismatch`);
      }
      if (backend === "fixture" && execution?.backend === "real") problem(`${side}-execution.json: unexpected real backend`);
      if (!["completed", "timed_out", "cancelled", "not_started", "spawn_error"].includes(execution?.state)) problem(`${side}-execution.json: bad state`);
      for (const field of ["state", "exit_code", "signal", "started_at", "ended_at", "stdout_sha256", "stderr_sha256", "observed_input", "argv", "env_keys"]) {
        if (execution[field] === undefined) problem(`${side}-execution.json: ${field} missing`);
      }
      if (typeof execution.observed_input !== "string") problem(`${side}-execution.json: observed_input missing`);
      else if (execution.observed_input === "unobserved") {
        if (fs.existsSync(path.join(directory, `${side}-observed-input.json`))) problem(`${side}: observed file exists but execution says unobserved`);
      } else {
        const observedName = `${side}-observed-input.json`;
        if (!listed.has(observedName)) problem(`${side}: observed file referenced but not listed`);
        else if (manifest.files[observedName] !== execution.observed_input) problem(`${side}: observed digest disagrees with execution record`);
      }
      if (!Array.isArray(execution.argv) || !Array.isArray(execution.env_keys)) problem(`${side}-execution.json: argv/env_keys missing`);
      // execution 里声明的 stdout/stderr 摘要必须与归档文件（经 manifest 校验）一致。
      for (const stream of ["stdout", "stderr"]) {
        const archive = `${side}-${stream}${stream === "stdout" ? ".json" : ".log"}`;
        if (manifest.files[archive] !== execution[`${stream}_sha256`]) {
          problem(`${side}: execution ${stream} digest disagrees with the archive`);
        }
      }
      executions[side] = execution;
    } catch { problem(`${side}-execution.json is not strict JSON`); }
  }
  let request = null;
  const requestRaw = read("request.json");
  if (requestRaw) {
    try {
      request = strictJson(requestRaw.toString("utf8"));
      if (request?.backend !== backend) problem("request.json: backend disagrees with manifest");
      if (backend === "real" && request?.scenario !== undefined) problem("request.json: real backend cannot have a fixture scenario");
      if (backend === "real" && !/^[a-f0-9]{64}$/.test(request?.provenance_code?.["real-round.js"])) problem("request.json: missing real dispatch fingerprint");
      for (const key of ["packet_sha256", "material_sha256", "evidence_ids_sha256", "prompt_sha256", "argv", "adjudication_code"]) {
        if (request?.[key] === undefined) problem(`request.json: ${key} missing`);
      }
      if (request?.adjudication_code !== undefined && (request.adjudication_code === null || typeof request.adjudication_code !== "object" || Array.isArray(request.adjudication_code))) {
        problem("request.json: adjudication_code must be an object");
      }
      if (request?.argv !== undefined && (request.argv === null || typeof request.argv !== "object" || Array.isArray(request.argv))) {
        problem("request.json: argv must be an object");
      }
    } catch { problem("request.json is not strict JSON"); }
  }
  if (problems.length) return { integrity: "corrupt", problems, replay: null, exit_code: 2 };

  const row = backend === "real" && typeof request.entry_version === "string" && Object.hasOwn(ENTRY_COMPAT, request.entry_version)
    ? ENTRY_COMPAT[request.entry_version] : null;
  const compatible = row && request.adjudication_code["review-run.js"] === row["review-run.js"] &&
    (!row.forbiddenRecord || !listed.has(row.forbiddenRecord));
  const drift = Object.entries(ADJUDICATION_FILES).filter(([name, file]) => {
    const archived = request.adjudication_code[name];
    if (!compatible) return archived !== sha256File(file);
    // Replay uses the installed judge and schema even for a pinned entry.
    return archived !== row[name] || (name !== "review-run.js" && sha256File(file) !== row[name]);
  }).map(([name]) => name);
  if (drift.length) return { integrity: "ok", ...stream, replay: "version_drift", drifted: drift, exit_code: 2 };
  // After the exact adjudicator hashes match, a real archive may not omit,
  // override or partially record this executable's policy.
  if (backend === "real" && !matchesRealModelPolicy(request.model_policy)) {
    return { integrity: "ok", ...stream, replay: "mismatch", problems: ["request.json model_policy differs from the installed real review contract"], exit_code: 2 };
  }
  if (backend === "fixture" && request.model_policy !== undefined) {
    return { integrity: "ok", replay: "mismatch", problems: ["fixture request.json must not declare a real model_policy"], exit_code: 2 };
  }

  // 从归档与实收数据重算。
  const packetBytes = read("packet.json");
  const materialBytes = read("material.txt");
  const idsBytes = read("evidence-ids.json");
  const promptBytes = read("prompt.txt");
  const recomputed = {
    packet_sha256: hash(packetBytes),
    material_sha256: hash(materialBytes),
    evidence_ids_sha256: hash(idsBytes),
    prompt_sha256: hash(promptBytes),
  };
  const replayProblems = [];
  if (!compatible && (backend === "real" || request.material_kind !== undefined) && !MATERIAL_KINDS.includes(request.material_kind)) {
    replayProblems.push("request.json material_kind missing or invalid");
  }
  if (!compatible && backend === "real" && !isDeepStrictEqual(request.planning, PLANNING)) {
    replayProblems.push("request.json planning missing or invalid");
  }
  let inputs = null;
  try {
    inputs = buildRunPacket(packetBytes);
    if (!inputs.materialBytes.equals(materialBytes)) replayProblems.push("material.txt does not match the packet");
    if (!inputs.idsBytes.equals(idsBytes)) replayProblems.push("evidence-ids.json does not match the packet");
    if (Buffer.compare(Buffer.from(inputs.prompt, "utf8"), promptBytes) !== 0) replayProblems.push("prompt.txt does not match the packet");
    for (const key of ["packet_sha256", "material_sha256", "evidence_ids_sha256", "prompt_sha256"]) {
      if (recomputed[key] !== request[key]) replayProblems.push(`request.json ${key} disagrees with the archive`);
    }
  } catch (error) { replayProblems.push(`packet does not reparse: ${String(error?.message ?? error).slice(0, 120)}`); }
  const cancelled = ["zcode", "mmx"].some(side => executions[side]?.state === "cancelled" ||
    (request.operation?.separate_reason && executions[side]?.state === "not_started"));
  const sides = {};
  for (const side of ["zcode", "mmx"]) {
    if (JSON.stringify(executions[side].argv) !== JSON.stringify(request.argv[side])) {
      replayProblems.push(`${side}: executed argv differs from the request`);
    }
    let observed = null;
    if (executions[side].observed_input !== "unobserved") {
      try { observed = readJsonFile(path.join(directory, `${side}-observed-input.json`)); } catch { observed = {}; }
      if (observed === null || typeof observed !== "object" || Array.isArray(observed)) observed = {}; // 与 run 侧同降级：坏/falsey 内容交给绑定检查拒票
    }
    sides[side] = evaluateSide(side, {
      execution: executions[side],
      stdoutBytes: read(`${side}-stdout.json`),
      observed,
      expected: {
        backend, materialBytes, idsBytes, nativeEntry: request.native_entries?.[side],
        ids: inputs ? inputs.ids : [],
        prompt: promptBytes.toString("utf8"),
        promptBytes,
        argv: (request.argv && request.argv[side]) || [],
        requiredModel: request.model_policy?.[side],
      },
    });
  }
  const outcome = tally({ cancelled, sides });
  let result = null;
  try { result = readJsonFile(path.join(directory, "result.json")); } catch { replayProblems.push("result.json is not strict JSON"); }
  // 合法 JSON 但根不是对象（null 等 falsey 值）同样按畸形处理，不能静默跳过比对。
  if (result !== null && (typeof result !== "object" || Array.isArray(result))) {
    replayProblems.push("result.json must be a JSON object");
    result = null;
  }
  if (!result) {
    if (!replayProblems.some(problem => problem.startsWith("result.json"))) replayProblems.push("result.json missing or unusable");
  } else {
    if (result.backend !== backend) replayProblems.push("result.json backend differs from the manifest");
    if (result.scenario !== request.scenario) replayProblems.push("result.json scenario differs from the request");
    if (JSON.stringify(result.operation) !== JSON.stringify(request.operation)) replayProblems.push("result.json operation differs from the request");
    if ((backend === "real" && !matchesRealModelPolicy(result.model_policy)) ||
        (backend === "fixture" && result.model_policy !== undefined)) {
      replayProblems.push("result.json model_policy differs from the request");
    }
    if (result.round_status !== outcome.round_status) replayProblems.push(`result.json round_status ${result.round_status} != replayed ${outcome.round_status}`);
    if (result.review_gate !== outcome.review_gate) replayProblems.push(`result.json review_gate ${result.review_gate} != replayed ${outcome.review_gate}`);
    if (result.review_scope !== "submitted_material") replayProblems.push("result.json review_scope differs from the review contract");
    if (result.goal_status !== "UNVERIFIED") replayProblems.push("result.json goal_status differs from the review contract");
    if (inputs && JSON.stringify(result.material_warnings) !== JSON.stringify(inputs.warnings)) {
      replayProblems.push("result.json material_warnings differ from the archived packet");
    }
    if (result.cancelled !== cancelled) replayProblems.push(`result.json cancelled ${result.cancelled} != replayed ${cancelled}`);
    if (result.exit_code !== outcome.exit_code) replayProblems.push(`result.json exit_code ${result.exit_code} != replayed ${outcome.exit_code}`);
    if (result.families_known !== outcome.families_known) replayProblems.push(`result.json families_known ${result.families_known} != replayed ${outcome.families_known}`);
    if (result.independent !== outcome.independent) replayProblems.push(`result.json independent ${result.independent} != replayed ${outcome.independent}`);
    for (const side of ["zcode", "mmx"]) {
      const recorded = result.providers?.[side];
      if (!recorded) { replayProblems.push(`result.json missing provider ${side}`); continue; }
      const replayed = sides[side];
      if (!compatible && JSON.stringify(recorded.failure) !== JSON.stringify(replayed.failure)) {
        replayProblems.push(`${side}: failure disagrees with the archived execution and receipt`);
      }
      if (recorded.eligible !== replayed.eligible) replayProblems.push(`${side}: eligible ${recorded.eligible} != replayed ${replayed.eligible}`);
      if (recorded.gate !== replayed.gate) replayProblems.push(`${side}: gate ${recorded.gate} != replayed ${replayed.gate}`);
      if (recorded.model_family !== replayed.model_family) replayProblems.push(`${side}: model_family ${recorded.model_family} != replayed ${replayed.model_family}`);
      if (recorded.material_bound !== replayed.material_bound) replayProblems.push(`${side}: material_bound ${recorded.material_bound} != replayed ${replayed.material_bound}`);
      if ((recorded.reason ?? null) !== (replayed.reason ?? null)) replayProblems.push(`${side}: reason ${JSON.stringify(recorded.reason)} != replayed ${JSON.stringify(replayed.reason)}`);
      if (JSON.stringify(recorded.diagnostic?.text ?? null) !== JSON.stringify(replayed.diagnostic?.text ?? null)) replayProblems.push(`${side}: diagnostic.text disagrees with the archived receipt`);
      if ((recorded.diagnostic?.gate ?? null) !== (replayed.diagnostic?.gate ?? null)) replayProblems.push(`${side}: diagnostic.gate ${recorded.diagnostic?.gate} != replayed ${replayed.diagnostic?.gate}`);
      if ((recorded.diagnostic?.receipt_status ?? null) !== (replayed.diagnostic?.receipt_status ?? null)) replayProblems.push(`${side}: diagnostic.receipt_status ${recorded.diagnostic?.receipt_status} != replayed ${replayed.diagnostic?.receipt_status}`);
      if (JSON.stringify(recorded.diagnostic?.details ?? null) !== JSON.stringify(replayed.diagnostic?.details ?? null)) replayProblems.push(`${side}: diagnostic.details disagrees with the archived receipt`);
      if ((recorded.coverage_declared ?? null) !== (replayed.coverage_declared ?? null)) replayProblems.push(`${side}: coverage_declared ${JSON.stringify(recorded.coverage_declared)} != replayed ${JSON.stringify(replayed.coverage_declared)}`);
      if (recorded.model !== replayed.model) replayProblems.push(`${side}: model ${JSON.stringify(recorded.model)} != replayed ${JSON.stringify(replayed.model)}`);
      if (JSON.stringify(recorded.review ?? null) !== JSON.stringify(replayed.review ?? null)) replayProblems.push(`${side}: review content disagrees with the replayed adjudication`);
    }
  }
  return {
    integrity: "ok",
    ...stream,
    replay: replayProblems.length ? "mismatch" : "match",
    ...(compatible ? { compatible_entry_version: request.entry_version } : {}),
    backend,
    problems: replayProblems,
    replayed: { round_status: outcome.round_status, review_gate: outcome.review_gate, cancelled },
    exit_code: replayProblems.length ? 2 : 0,
    note: "local self-consistency check only: it does not prove what the upstream model received and cannot detect tampering",
  };
}

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

function parentDeadlineWarning() {
  const { parentMarginSeconds } = loadSibling("zcode-mmx-review/scripts/real-round.js");
  const margin = parentMarginSeconds(process.env.MMX_GLOBAL_SLOT, SUPERVISOR_MARGIN_SECONDS);
  const profiles = Object.fromEntries(Object.entries(TIMEOUT_PROFILES).map(([name, seconds]) => [name, {
    request_seconds: seconds, mmx_wrapper_seconds: seconds + MMX_WRAPPER_MARGIN_SECONDS, parent_seconds: seconds + margin,
  }]));
  return { name: "parent_deadline", profiles, kill_grace_seconds: REAL_KILL_GRACE_SECONDS,
    note: "The entry process may run until parent_seconds plus the kill grace. Dispatch run in the background and follow with status --run." };
}

function doctorVerdict(checks) {
  const first = checks.find(check => !check.ok);
  return first ? { status: "failed", reason: first.reason } : { status: "ok" };
}

function doctorOffline(root = SKILLS) {
  const checks = [];
  const required = [
    "zcode/scripts/review.js", "zcode/scripts/zcode-chat.js", "zcode/references/review-v1.schema.json",
    "zcode/scripts/request-budget.js", "zcode/scripts/request-budget-preload.cjs",
    "zcode/.zcode-release.json",
    "mmx/scripts/mmx-chat.js", "mmx/references/review-v1.schema.json", "mmx/profiles/local.json",
    "mmx/scripts/mmx-native-budget.js", "mmx/scripts/fetch-timeout-guard.js",
    "mmx/scripts/mmx-message-stream.js",
    "zcode-mmx-review/scripts/review-run.js", "zcode-mmx-review/scripts/real-round.js",
    "zcode-mmx-review/scripts/sharded-review.js", "zcode-mmx-review/scripts/shard-coverage.js",
    "zcode-mmx-review/scripts/release-lease.js", "zcode-mmx-review/scripts/goal-check.js",
    "zcode-mmx-review/examples/packet.json", "zcode-mmx-review/examples/packet-v2.json",
    "zcode-mmx-review/tests/fixtures/backends/zcode-fake-wrapper.cjs",
    "zcode-mmx-review/tests/fixtures/backends/mmx-fake-wrapper.cjs",
    "zcode-mmx-review/tests/fixtures/backends/scenarios.json",
    "zcode-mmx-review/tests/fixtures/native/fake-zcode-cli.cjs",
    "zcode-mmx-review/tests/fixtures/native/mmx",
  ];
  for (const relative of required) {
    const file = path.join(root, relative);
    let ok = true;
    try { if (fs.lstatSync(file).isSymbolicLink() || !fs.statSync(file).isFile()) ok = false; } catch { ok = false; }
    checks.push({ name: `file:${relative}`, ok, ...(!ok ? { reason: "dependency_missing" } : {}) });
  }
  try {
    const a = fs.readFileSync(path.join(root, "zcode/references/review-v1.schema.json"));
    const b = fs.readFileSync(path.join(root, "mmx/references/review-v1.schema.json"));
    checks.push({ name: "review_schema_byte_equal", ok: a.equals(b) });
  } catch { checks.push({ name: "review_schema_byte_equal", ok: false }); }
  try {
    const marker = readJsonFile(path.join(root, "zcode/.zcode-release.json"));
    const versionRun = spawnSync(process.execPath, [path.join(root, "zcode/scripts/zcode-chat.js"), "--version"], { encoding: "utf8", timeout: 15000, shell: false });
    const version = versionRun.status === 0 ? strictJson(versionRun.stdout).version : null;
    checks.push({ name: "zcode_release_version_matches_wrapper", ok: marker?.format === 1 && typeof marker?.version === "string" && marker.version === version, manifest_version: marker?.version ?? null, wrapper_version: version });
  } catch { checks.push({ name: "zcode_release_version_matches_wrapper", ok: false }); }
  try {
    require(path.join(root, "zcode/scripts/zcode-chat.js")).checkInstall();
    checks.push({ name: "zcode_check_install", ok: true });
  } catch { checks.push({ name: "zcode_check_install", ok: false }); }
  const reasons = {
    review_schema_byte_equal: "review_schema_mismatch",
    zcode_release_version_matches_wrapper: "zcode_release_version_mismatch",
    zcode_check_install: "zcode_install_mismatch",
  };
  for (const check of checks) if (!check.ok) check.reason ??= reasons[check.name];
  checks.push({ name: "cli", ok: true, result: "unchecked" });
  return {
    ...doctorVerdict(checks), warnings: [parentDeadlineWarning()],
    mode: "offline", platform: process.platform, arch: process.arch, checks, profiles: TIMEOUT_PROFILES,
    real_api: "not_called",
    note: "proves only that the manifest matches local files; it does not vouch for provenance or CLI readiness",
  };
}

// ---------------------------------------------------------------------------
// pack（材料合同 v2 组装；不启动 git，也不运行测试）
// ---------------------------------------------------------------------------

// 日志尾部：取末尾不超过 limit 的字节，按 UTF-8 字符边界截取。
function tailUtf8(bytes, limit = LIMITS.logTailBytes) {
  if (bytes.length <= limit) return bytes.toString("utf8");
  let slice = bytes.subarray(bytes.length - limit);
  // 开头若是多字节字符的中间字节，跳到下一个字符边界；极端情况下整段都是
  // 中间字节时清空（返回空串），不产生替换字符。
  while (slice.length && (slice[0] & 0xc0) === 0x80) slice = slice.subarray(1);
  return slice.toString("utf8");
}

function readJsonArgument(file, what) {
  let parsed;
  try { parsed = strictJson(fs.readFileSync(file, "utf8")); }
  catch (error) { fail(`${what} (${file}) is unreadable or not strict JSON: ${String(error?.message ?? error).slice(0, 80)}`); }
  return parsed;
}

function readUtf8Argument(file, what) {
  const bytes = fs.readFileSync(file);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { fail(`${what} (${file}) is not valid UTF-8; patches and logs must be losslessly representable`); }
}

function packFrom(args) {
  const packet = {};
  if (args.facts) {
    const facts = readJsonArgument(args.facts, "--facts");
    if (!Array.isArray(facts) || facts.some(fact => fact === null || typeof fact !== "object" || Array.isArray(fact) ||
        Object.keys(fact).length !== 2 || typeof fact.id !== "string" || typeof fact.text !== "string" || !fact.text.trim())) {
      fail("--facts must be a JSON array of {id, text}");
    }
    packet.facts = facts;
  }
  if (args.goalFile) {
    const goal = readJsonArgument(args.goalFile, "--goal-file");
    if (goal === null || typeof goal !== "object" || Array.isArray(goal)) fail("--goal-file must be a JSON object");
    packet.goal = goal;
  }
  if (args.patchFile) {
    const patch = readUtf8Argument(args.patchFile, "--patch-file");
    const bytes = Buffer.from(patch, "utf8");
    if (!bytes.length) fail("--patch-file is empty; an empty patch cannot be represented");
    if (bytes.length > LIMITS.patchMaxBytes) fail(`--patch-file exceeds ${LIMITS.patchMaxBytes} bytes`);
    packet.changes = {
      kind: args.kind,
      base: args.base,
      ...(args.head ? { head: args.head } : {}),
      patch,
      patch_sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  }
  if (args.testLogs.length) {
    packet.execution = { tests: args.testLogs.map(triple => {
      const bytes = fs.readFileSync(triple.log);
      // 日志与补丁同门槛：不能无损 UTF-8 表示的输入拒绝，不把替换字符带进材料。
      try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { fail(`--test-log (${triple.log}) is not valid UTF-8; patches and logs must be losslessly representable`); }
      return {
        cmd: triple.cmd,
        exit_code: triple.exit,
        source: "host_reported",
        log_bytes: bytes.length,
        log_sha256: createHash("sha256").update(bytes).digest("hex"),
        tail_only: true,
        output_tail: tailUtf8(bytes),
      };
    }) };
  }
  if (args.claimsFile) {
    const claims = readJsonArgument(args.claimsFile, "--claims-file");
    if (!Array.isArray(claims) || claims.some(value => typeof value !== "string" || !value.trim())) fail("--claims-file must be a JSON array of nonempty strings");
    packet.claims = claims;
  }
  const hasSection = ["goal", "changes", "execution", "claims"].some(key => packet[key] !== undefined);
  if (hasSection || packet.facts) packet.provenance = { generated_by: "review-run pack", packet_version: 2 };
  // 与 run/verify 共用同一套校验和规范化；pack 不得写出 run 会拒收的包。
  const validated = packetFrom(JSON.stringify(packet));
  if (validated.changes !== undefined) verifyChanges(validated.changes);
  evidenceIdsFrom(validated); // 保留 ID 冲突等 ID 层校验也在 pack 侧执行。
  materialFrom(validated); // 同时强制 material 上限。
  return validated;
}

function parsePackArgs(argv) {
  const args = { action: "pack", testLogs: [] };
  const singles = { "--out": "out", "--facts": "facts", "--goal-file": "goalFile", "--patch-file": "patchFile", "--base": "base", "--kind": "kind", "--head": "head", "--claims-file": "claimsFile" };
  const seen = new Set();
  const logs = [], cmds = [], exits = [];
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--test-log") { if (!argv[i + 1] || argv[i + 1].startsWith("--")) fail("--test-log requires exactly one value"); logs.push(argv[++i]); continue; }
    if (flag === "--test-cmd") { if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) fail("--test-cmd requires exactly one value"); cmds.push(argv[++i]); continue; }
    if (flag === "--test-exit") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--") || !/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) fail("--test-exit requires an integer");
      exits.push(Number(value)); i++; continue;
    }
    if (!Object.hasOwn(singles, flag) || seen.has(flag)) fail(`unknown or duplicate option: ${flag}`);
    seen.add(flag);
    if (!argv[i + 1] || argv[i + 1].startsWith("--")) fail(`${flag} requires exactly one value`);
    args[singles[flag]] = argv[++i];
  }
  if (!(logs.length === cmds.length && cmds.length === exits.length)) fail("--test-log/--test-cmd/--test-exit must appear in complete triples");
  args.testLogs = logs.map((log, index) => ({ log, cmd: cmds[index], exit: exits[index] }));
  if (!args.out) fail("pack requires --out");
  if (args.patchFile && (!args.base || !args.kind)) fail("--patch-file requires --base and --kind");
  if (!args.patchFile && (args.base || args.kind || args.head)) fail("--base/--kind/--head only pair with --patch-file");
  if (args.kind && !["worktree_patch", "commit_range"].includes(args.kind)) fail("--kind must be worktree_patch or commit_range");
  if (args.kind === "commit_range" && !args.head) fail("commit_range requires --head");
  if (args.kind === "worktree_patch" && args.head) fail("worktree_patch must not carry --head");
  if (args.base && !SHA40.test(args.base)) fail("--base must be a 40-hex SHA");
  if (args.head && !SHA40.test(args.head)) fail("--head must be a 40-hex SHA");
  return args;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function operationReason(value) {
  return typeof value === "string" && Boolean(value.trim()) && value.length <= 240 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function runOperation(args) {
  const operation = {};
  if (args.requireEvidence) operation.required_evidence = args.requireEvidence;
  if (args.timeoutReason) operation.timeout_reason = args.timeoutReason;
  if (args.separateReason) operation.separate_reason = args.separateReason;
  if (args.retryFrom) {
    const prior = path.resolve(args.retryFrom);
    const replay = verifyReviewArchive(prior);
    if (replay.exit_code !== 0 || replay.backend !== args.backend || replay.compatible_entry_version) {
      fail("retry requires a terminal archive that replays under the matching backend and version");
    }
    const result = readJsonFile(path.join(prior, "result.json"));
    if (args.backend === "real") {
      if (result.cancelled) fail("cancelled requests require resolution before any retry");
      const paths = result.sharded ? result.shards.map(shard => path.join(prior, "parts", shard.id, "run")) : [prior];
      for (const dir of paths) {
        for (const side of ["zcode", "mmx"]) {
          const execution = readJsonFile(path.join(dir, `${side}-execution.json`));
          if (execution.state !== "completed" || execution.signal) fail("prior provider request outcome is unknown");
          const receipt = readJsonFile(path.join(dir, `${side}-stdout.json`));
          const failure = receipt.provider_failure;
          if (["timeout", "cancelled"].includes(receipt.status) || receipt.termination_warning ||
              receipt.transport_diagnostic || receipt.stream_error_detail || receipt.stream_failure ||
              ["held_for_recovery", "release_unverified"].includes(receipt.provider_slot) ||
              (receipt.cli_invoked && receipt.status === "api_error" &&
               !(failure?.http_status >= 400 || Number.isSafeInteger(failure?.provider_error_code)))) {
            fail("prior provider request outcome is unknown");
          }
          if (receipt.status === "quota_error" && failure?.retryable === false) {
            fail("the provider marked the prior quota rejection as non-retryable");
          }
          if (failure?.retry_after_present && (!Number.isSafeInteger(failure.retry_after_seconds) ||
              !Number.isFinite(Date.parse(execution.ended_at)) ||
              Date.now() - Date.parse(execution.ended_at) < 1000 * failure.retry_after_seconds)) {
            fail("the previous provider Retry-After has not been satisfied");
          }
        }
      }
    }
    operation.retry = {
      reason: args.retryReason,
      previous_manifest_sha256: sha256File(path.join(prior, "record-manifest.json")),
      previous_result_sha256: sha256File(path.join(prior, "result.json")),
    };
  }
  return Object.keys(operation).length ? operation : undefined;
}

function resolveMaterialKind(args) {
  let inherited;
  if (args.retryFrom) {
    const prior = path.resolve(args.retryFrom);
    const name = fs.existsSync(path.join(prior, "sharded-request.json")) ? "sharded-request.json" : "request.json";
    inherited = readJsonFile(path.join(prior, name)).material_kind;
    if (inherited !== undefined && args.materialKind !== undefined && args.materialKind !== inherited) {
      fail("--material-kind differs from the retried run");
    }
  }
  const kind = args.materialKind ?? inherited;
  if (args.backend === "real" && kind === undefined) fail("--material-kind is required for a real run");
  if (kind !== undefined && !MATERIAL_KINDS.includes(kind)) fail("--material-kind must be " + MATERIAL_KINDS.join("|"));
  return kind;
}

function argsFrom(argv) {
  const action = argv[0];
  if (!["doctor", "run", "status", "verify", "pack", "validate-mmx"].includes(action)) fail(USAGE);
  if (action === "pack") return parsePackArgs(argv);
  const args = { action, timeout: LIMITS.defaultTimeout, maxTokens: LIMITS.defaultMaxTokens, maxShards: 1 };
  const allowed = action === "doctor" ? ["--offline", "--runtime", "--json", "--mmx-bin-dir"]
    : action === "validate-mmx" ? ["--receipt", "--evidence-ids-file"]
    : ["status", "verify"].includes(action) ? ["--run"]
    : ["--backend", "--material-kind", "--scenario", "--packet", "--out", "--profile", "--timeout-seconds", "--max-tokens", "--max-shards", "--mmx-bin-dir", "--require-evidence", "--timeout-reason", "--separate-reason", "--retry-from", "--retry-reason"];
  const names = { "--material-kind": "materialKind", "--timeout-seconds": "timeout", "--max-tokens": "maxTokens", "--max-shards": "maxShards", "--mmx-bin-dir": "mmxBinDir",
    "--require-evidence": "requireEvidence", "--timeout-reason": "timeoutReason", "--separate-reason": "separateReason", "--retry-from": "retryFrom", "--retry-reason": "retryReason" };
  const seen = new Set();
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i];
    if (!allowed.includes(flag) || seen.has(flag)) fail(`unknown or duplicate option: ${flag}`);
    seen.add(flag);
    if (["--offline", "--runtime", "--json"].includes(flag)) args[flag.slice(2)] = true;
    else {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) fail(`${flag} requires exactly one value`);
      args[names[flag] ?? flag.slice(2)] = argv[++i];
    }
  }
  if (action === "run") {
    if (!args.backend) fail("--backend is required and has no default");
    if (!["fixture", "real"].includes(args.backend)) fail(`unsupported backend: ${args.backend}`);
    if (!args.packet || !args.out) fail("run requires --packet and --out");
    if (args.materialKind !== undefined && !MATERIAL_KINDS.includes(args.materialKind)) fail("--material-kind must be " + MATERIAL_KINDS.join("|"));
    if (args.backend === "real" && !args.retryFrom && !args.materialKind) fail("--material-kind is required for a real run");
    if (args.requireEvidence && !["goal", "change"].includes(args.requireEvidence)) fail("--require-evidence must be goal or change");
    if (args.backend === "fixture" && !args.scenario) fail("fixture requires --scenario");
    if (args.backend === "real" && args.scenario) fail("--scenario only applies to the fixture backend");
    args.profile ??= "default";
    if (!Object.hasOwn(TIMEOUT_PROFILES, args.profile)) fail("--profile must be default or video");
    args.timeout = seen.has("--timeout-seconds") ? Number(args.timeout) : TIMEOUT_PROFILES[args.profile];
    args.maxTokens = Number(args.maxTokens);
    args.maxShards = validateMaxShards(Number(args.maxShards));
    if (args.backend !== "real" && seen.has("--max-shards")) fail("--max-shards applies only to the real backend");
    if (args.mmxBinDir && (args.backend !== "real" || !path.isAbsolute(args.mmxBinDir))) fail("--mmx-bin-dir requires real mode and an absolute directory");
    if (!Number.isSafeInteger(args.timeout) || args.timeout < LIMITS.timeoutMin || args.timeout > LIMITS.timeoutMax) fail(`--timeout-seconds must be an integer in ${LIMITS.timeoutMin}..${LIMITS.timeoutMax}`);
    if (!Number.isSafeInteger(args.maxTokens) || args.maxTokens < 1) fail("--max-tokens must be a positive safe integer");
    if (args.backend === "real" && args.maxTokens > LIMITS.defaultMaxTokens) fail(`--max-tokens exceeds the supported ceiling of ${LIMITS.defaultMaxTokens}`);
    for (const flag of ["--timeout-reason", "--separate-reason", "--retry-reason"]) {
      if (seen.has(flag) && !operationReason(args[names[flag]])) fail(`${flag} requires a short nonempty reason on one line`);
    }
    if (args.backend === "real" && args.timeout < LIMITS.defaultTimeout && !args.timeoutReason) {
      fail("--timeout-reason is required when shortening the real request timeout");
    }
    if (Boolean(args.retryFrom) !== Boolean(args.retryReason)) fail("--retry-from and --retry-reason must be supplied together");
  }
  if (action === "doctor" && ((args.runtime && args.offline) ||
      (args.mmxBinDir && (!args.runtime || !path.isAbsolute(args.mmxBinDir))))) fail("doctor --mmx-bin-dir requires --runtime and an absolute directory");
  if (["status", "verify"].includes(action) && !args.run) fail(`${action} requires --run`);
  if (action === "validate-mmx" && (!args.receipt || !args["evidence-ids-file"])) fail(USAGE);
  return args;
}

// Inspect a single receipt against the host's evidence IDs. This never creates a dual-review vote.
function validateMmxReceipt(receipt, ids) {
  if (receipt?.status !== "ok" || receipt.cli_invoked !== true || receipt.exit_code !== 0 ||
      receipt.complete !== true || receipt.truncated !== false || typeof receipt.text !== "string" ||
      typeof receipt.model !== "string" || !receipt.model.trim() ||
      receipt.model_identity_source !== "response.model" ||
      !["end_turn", "stop_sequence"].includes(receipt.stop_reason)) {
    return { review_gate: "NOT_EVALUATED", reason: "invalid_receipt" };
  }
  try {
    const { review_gate, review } = validateReview(receipt.text, ids);
    return { review_gate, coverage_declared: coverageDeclared(review.summary), findings: review.findings.length };
  } catch {
    return { review_gate: "NOT_EVALUATED", reason: "invalid_review_or_evidence" };
  }
}

function runtimeReport(mmxBinDir) {
  const report = doctorOffline();
  try {
    const { proofs, deadlineMs, env } = require("./real-round.js").inspectRealBackend({
      timeoutSeconds: LIMITS.defaultTimeout, envBase: { PATH: process.env.PATH }, mmxBinDir,
    });
    report.checks = report.checks.filter(check => check.name !== "cli");
    report.checks.push(checkZcodeDefaultModel(env.zcode));
    for (const [side, proof] of Object.entries(proofs)) {
      const ok = proof.ok && /^[a-f0-9]{64}$/.test(proof.entry_sha256);
      report.checks.push({ name: `runtime:${side}`, ...proof, ok, cli_invoked: false,
        ...(!ok ? { reason: proof.reason || "missing_entry_fingerprint" } : {}) });
    }
    report.timeouts = {
      standalone: { zcode: zcodeDefaultTimeout, mmx_request: mmxProfile.request_timeout_seconds, mmx_wrapper: mmxProfile.wrapper_timeout_seconds },
      unified: { zcode: LIMITS.defaultTimeout, mmx_request: LIMITS.defaultTimeout,
        mmx_wrapper: LIMITS.defaultTimeout + MMX_WRAPPER_MARGIN_SECONDS, parent_seconds: deadlineMs / 1000 },
    };
  } catch {
    report.checks.push({ name: "runtime", ok: false, reason: "invalid_runtime_selection", cli_invoked: false });
  }
  report.mode = "runtime_preflight";
  Object.assign(report, doctorVerdict(report.checks));
  report.note = "Verifies local launch, model selection and request-budget prerequisites without invoking either provider CLI.";
  return report;
}

function newOutputDirectory(value) {
  const out = path.resolve(value);
  let exists, parent;
  try {
    exists = fs.lstatSync(out, { throwIfNoEntry: false });
    parent = fs.statSync(path.dirname(out));
  } catch { fail("--out requires an accessible existing parent directory"); }
  if (exists) fail(`--out must be a new directory: ${out} already exists`);
  if (!parent.isDirectory()) fail("--out requires an existing parent directory");
  return out;
}

// Run every doctor --runtime check before dispatch, so a doctor failure is
// always recorded by run with the same top-level reason.
function requireRuntime(mmxBinDir) {
  const report = runtimeReport(mmxBinDir);
  const failed = report.checks.filter(check => !check.ok);
  if (!failed.length) return;
  const first = failed[0];
  const model = first.name === "zcode:default_model";
  const side = model ? "zcode" : first.name.startsWith("runtime:") ? first.name.slice(8) : null;
  throw new PreflightError({ ...(model ? first : {}), side, reason: report.reason,
    failed_checks: failed.map(({ name, reason }) => ({ name, reason })) });
}

function savePreflight(out, materialKind, error) {
  const report = { status: "preflight_failed", round_status: "NOT_EVALUATED", review_gate: "NOT_EVALUATED",
    native_requests: 0, side: error.side ?? null, reason: error.reason ?? "runtime_unavailable",
    material_kind: materialKind, exit_code: 2 };
  for (const field of ["dependency", "detail", "effective", "host_default", "remediation", "version_probe", "failed_checks"]) {
    if (error[field] !== undefined) report[field] = error[field];
  }
  fs.mkdirSync(out, { mode: 0o700 });
  saveNew(path.join(out, "preflight.json"), JSON.stringify(report, null, 2) + "\n");
  process.stdout.write(JSON.stringify(report) + "\n");
  return report;
}

// Do not depend on argument parsing, shard planning or a partially loaded
// wrapper when the install is broken. Never write into an existing directory.
function dependencyFailure(argv) {
  process.stderr.write(`error: dependency_missing: ${loadSibling.missing}\n`);
  const single = flag => {
    const i = argv.indexOf(flag);
    if (i > 0 && i === argv.lastIndexOf(flag)) return argv[i + 1];
  };
  const out = single("--out");
  if (argv[0] === "run" && single("--backend") === "real" && out && !out.startsWith("--")) {
    const kind = single("--material-kind");
    try {
      savePreflight(newOutputDirectory(out), MATERIAL_KINDS.includes(kind) ? kind : null,
        { reason: "dependency_missing", dependency: loadSibling.missing });
    } catch { /* An unsafe path, a race or a failed write must not expose the path. */ }
  }
  return 2;
}

async function main(argv) {
  if (argv[0] === "validate-mmx") {
    let result;
    try {
      const args = argsFrom(argv);
      const read = file => strictJson(new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file)));
      result = validateMmxReceipt(read(args.receipt), validateIds(read(args["evidence-ids-file"])));
    } catch {
      result = { review_gate: "NOT_EVALUATED", reason: "invalid_input" };
    }
    process.stdout.write(JSON.stringify({ scope: "single_mmx_receipt", ...result }) + "\n");
    return result.review_gate === "PASS" ? 0 : result.review_gate === "FAIL" ? 1 : 2;
  }
  const args = argsFrom(argv);
  if (args.action === "doctor") {
    const report = args.runtime ? runtimeReport(args.mmxBinDir) : doctorOffline();
    if (args.json) process.stdout.write(JSON.stringify(report) + "\n");
    else {
      for (const check of report.checks) {
        const detail = check.host_default ? JSON.stringify(check) : !check.ok ? JSON.stringify(check).slice(0, 160) : "";
        process.stdout.write(`${check.ok ? "ok" : "FAIL"}  ${check.name}${detail ? "  " + detail : ""}\n`);
      }
      process.stdout.write(`profiles (seconds): default=${report.profiles.default} video=${report.profiles.video}\n`);
      for (const warning of report.warnings) process.stdout.write(`WARN ${warning.name} ${JSON.stringify(warning)}\n`);
      process.stdout.write(`doctor: ${report.status} (${report.mode})\n`);
    }
    return report.status === "ok" ? 0 : 1;
  }
  if (args.action === "verify") {
    const report = verifyReviewArchive(path.resolve(args.run));
    process.stdout.write(JSON.stringify(report) + "\n");
    return report.exit_code;
  }
  if (args.action === "status") {
    const dir = path.resolve(args.run);
    if (!fs.statSync(dir).isDirectory()) fail("status requires a run directory");
    process.stdout.write(JSON.stringify(readRunStatus(dir)) + "\n");
    return 0;
  }
  if (args.action === "run") {
    const real = args.backend === "real";
    const out = newOutputDirectory(args.out);
    if (!real) {
      checkFixtureFile(SCENARIOS_FILE, path.dirname(SCENARIOS_FILE));
      const scenarios = readJsonFile(SCENARIOS_FILE);
      if (!Object.hasOwn(scenarios, args.scenario)) fail(`--scenario must name a key of tests/fixtures/backends/scenarios.json; got ${JSON.stringify(args.scenario)}`);
    }
    let packetBytes, plan, inputs, operation, materialKind;
    try {
      packetBytes = fs.readFileSync(args.packet);
      plan = real ? planRealReview(packetBytes, args.maxShards) : null;
      inputs = plan ? plan.input : buildRunPacket(packetBytes);
    } catch (error) { fail(error.message); }
    if (args.requireEvidence) {
      const required = args.requireEvidence === "change" ? ["no_goal", "no_changes", "no_execution"] : ["no_goal"];
      const missing = inputs.warnings.filter(warning => required.includes(warning));
      if (missing.length) fail(`missing required v2 review evidence: ${missing.join(", ")}`);
    }
    try {
      operation = runOperation(args);
      materialKind = resolveMaterialKind(args);
    } catch (error) { fail(error.message); }
    const assembled = assembleInputs({
      materialPath: path.join(out, "material.txt"), idsPath: path.join(out, "evidence-ids.json"),
      promptPath: path.join(out, "prompt.txt"), timeoutSeconds: args.timeout, maxTokens: args.maxTokens,
      realOut: real ? out : undefined,
      zcodeOutputDir: real ? path.join(out, "zcode-artifacts") : undefined,
    });
    const argvBySide = { zcode: assembled.zcode.argv, mmx: assembled.mmx.argv };
    const options = { backend: args.backend, out, scenario: args.scenario, materialKind, timeoutSeconds: args.timeout,
      maxTokens: args.maxTokens, argv: argvBySide, envBase: assembled.zcode.env, operation };
    let realBackend = null;
    if (real) {
      try {
        require("./release-lease.js").acquire(SKILLS);
        if (loadedRelease === null || releaseMark() !== loadedRelease) {
          throw new PreflightError({ reason: "release_changed", remediation: ["A release finished while this run was starting. Run the same command again with a new --out."] });
        }
        requireRuntime(args.mmxBinDir);
        realBackend = require("./real-round.js").createRealBackend({ ...options, mmxBinDir: args.mmxBinDir }, requireModelSelection);
      } catch (error) {
        const report = savePreflight(out, materialKind, error);
        const prefix = report.side === "zcode" ? "ZCode preflight failed" : "preflight failed";
        const detail = report.detail ? ` (${report.detail})` : "";
        process.stderr.write(`error: ${prefix}: ${report.reason}${detail}. No model request dispatched.\n`);
        return report.exit_code;
      }
      // The wrapper gets exactly the selection the preflight approved.
      const { provider_id, model_id, reasoning_level } = realBackend.modelSelection.effective;
      argvBySide.zcode.push("--provider", provider_id, "--model", model_id, "--reasoning-level", reasoning_level);
    }
    if (plan?.sharded) {
      const result = await require("./sharded-review.js").runShardedReview({
        packetBytes, out, maxShards: args.maxShards, timeoutSeconds: args.timeout, maxTokens: args.maxTokens, mmxBinDir: args.mmxBinDir,
        nativeEntries: realBackend.nativeEntries, operation, materialKind, modelSelection: realBackend.modelSelection,
      });
      process.stdout.write(JSON.stringify(result) + "\n");
      return result.exit_code;
    }
    fs.mkdirSync(out, { mode: 0o700 });
    recordRunOwner(out);
    if (real) saveNew(path.join(out, "zcode-model-selection.json"), JSON.stringify(realBackend.modelSelection, null, 2) + "\n");
    writeRunInputs(out, { packetBytes, inputs });
    const envKeys = Object.keys(assembled.zcode.env).sort();
    const request = real ? writeRunRequest(out, { ...options, envKeys, nativeEntries: realBackend.nativeEntries,
      versionProbe: realBackend.versionProbe }) : undefined;
    const round = await runReviewRound(inputs, { ...options, realBackend });
    // 只供测试：撑开"两侧 close 之后、记录写完之前"的窗口，供 CLI 层信号用例
    // 确定性发信号。默认 0，生产路径无延迟。该 env 不进入子进程环境与任何记录。
    const holdMs = real ? 0 : Number(process.env.ZMX_TEST_HOLD_BEFORE_RECORDS_MS ?? 0);
    if (Number.isSafeInteger(holdMs) && holdMs > 0) await new Promise(resolve => setTimeout(resolve, holdMs));
    const result = writeRunRecords(out, { ...options, envKeys, request, round });
    process.stdout.write(JSON.stringify(result) + "\n");
    return result.exit_code;
  }
  if (args.action === "pack") {
    const packet = packFrom(args);
    const out = path.resolve(args.out);
    if (fs.existsSync(out)) fail(`--out must be a new file: ${out} already exists`);
    saveNew(out, Buffer.from(JSON.stringify(packet, null, 2) + "\n", "utf8"));
    const warnings = materialWarnings(packet);
    process.stdout.write(JSON.stringify({ status: "ok", packet_file: out, material_warnings: warnings }) + "\n");
    return 0;
  }
  fail("unreachable action");
}

module.exports = {
  ENTRY_VERSION, ENTRY_COMPAT, LIMITS, PLANNING, TIMEOUT_PROFILES, USAGE, SKILLS, runtimeReport, checkZcodeDefaultModel,
  MATERIAL_KINDS, resolveMaterialKind, readRunStatus,
  packetFrom, materialFrom, evidenceIdsFrom, buildRunPacket, assembleInputs,
  materialWarnings, tailUtf8, parsePatch, diffstatText, verifyChanges, coverageDeclared,
  family, evaluateSide, tally, runFixtureRound: runReviewRound, verifyRun, doctorOffline, argsFrom, ADJUDICATION_FILES,
  writeRunInputs, writeRunRecords, validateMaxShards, planRealReview, verifyReviewArchive, runOperation, recordRunOwner,
};

if (require.main === module) {
  // 入口兜底：未预期的异常（promise 链之外：事件回调、流 error、定时器）统一
  // 退出码 2，不与 FAIL=1 混淆。只在直跑入口时安装，被 require 的库用法（测试）
  // 不受影响。只置 exitCode 不 process.exit——让在途的记录写出自然排空。
  process.on("uncaughtException", error => {
    process.stderr.write(`error: ${String(error?.message ?? error)}\n`);
    process.exitCode = 2;
  });
  const argv = process.argv.slice(2);
  // sharded-review imports this entry, so resolve it only after exporting.
  if (argv[0] === "run") {
    for (const file of ["shard-coverage.js", "sharded-review.js", "real-round.js", "release-lease.js"]) {
      loadSibling("zcode-mmx-review/scripts/" + file);
    }
  }
  if (loadSibling.missing) process.exitCode = dependencyFailure(argv);
  else main(argv).then(code => { process.exitCode = code ?? 0; })
    .catch(error => {
      if (loadSibling.missing) { process.exitCode = dependencyFailure(argv); return; }
      process.stderr.write(`${error.usage ? "usage error: " : "error: "}${String(error?.message ?? error)}\n`);
      process.exitCode = error.usage ? 2 : 2;
    });
}
