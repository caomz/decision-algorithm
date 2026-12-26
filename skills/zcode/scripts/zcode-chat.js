#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { createHash } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { buildPrompt, validateReview, validateIds, strictJson } = require("./review.js");
const { modelPin } = require("./request-budget.js");

const VERSION = "1.9.1";
const SUPPORTED_CLI = "0.17.1";
const VERSION_TIMEOUT_MS = 45000;
const SUPERVISOR_MARGIN_SECONDS = VERSION_TIMEOUT_MS / 1000 + 35;
const DEFAULT_TIMEOUT_SECONDS = 1200;
// The CLI accepts build/edit/plan/yolo/guarded. This wrapper only ever uses the
// two read-only modes: macOS keeps the plan mode it was accepted with, Windows
// keeps the guarded mode it was adapted to. ZCODE_CLI_MODE overrides both.
const CLI_MODES = Object.freeze(["plan", "guarded"]);
const DEFAULT_MODE = Object.freeze({ win32: "guarded" });
const MAX_BYTES = 64 * 1024 * 1024;
const RAW_STDOUT = "stdout.ndjson.gz";
// MAC-08: argv contains only a fixed short instruction. The COMPLETE rendered
// prompt (including review rules, schema and evidence IDs) always travels via
// one private UTF-8 attachment, regardless of its size.
const ATTACHED_PROMPT = "The attached file contains the complete request material. Review it exactly as instructed below and answer from it only.";
const ATTACHED_REVIEW = "Follow the attached review instructions using only the attachment. Return just the JSON object, starting with { and ending with }. Put coverage inside the summary string. No preamble or code fences.";
const DENIED_TOOLS = Object.freeze([
  "Read", "Write", "Edit", "ApplyPatch", "Bash", "Glob", "Grep", "WebFetch", "WebSearch", "js",
  "Agent", "Task", "Skill", "TodoRead", "TodoWrite", "ToolSearch", "LocalToolSearch", "DeferredToolCall",
  "EnterPlanMode", "ExitPlanMode", "AskUserQuestion", "TaskOutput", "TaskStop", "ReadTopicResource",
  "SearchPlugins", "SuggestPluginInstall", "SendMessage", "RespondToCoordinator", "submit_result", "escalate",
  "CronCreate", "CronList", "CronUpdate", "CronDelete", "CronPauseSelf", "OffPeakCreate", "OffPeakList",
  "ListSessions", "ReadSession", "CreateSession", "ForkSession", "SendToSession", "WaitSessions",
  "InterruptSession", "RenameSession", "ListProjects", "OpenSession", "SetSessionArchived", "SetSessionPinned",
  "CreateWorkflow", "AmendWorkflow", "SaveWorkflow", "EvalWorkflowSnippet", "ListWorkflowRuns",
  "GetWorkflowRun", "ResumeWorkflowRun", "ResolveWorkflowQuestion", "FillWorkflowHole", "ListSavedWorkflows", "ListModels", "GoalRead", "Workflow", "ReplyToChannel",
]);
const RUNTIME_CONFIG = Object.freeze({
  features: { mcp: false, subagent: false, memory: false, skill: false, compact: false, rewind: false },
  memory: { use: false }, plugins: { enabled: false }, skills: { enabled: false, includeInstructions: false },
  hooks: { enabled: false }, modelStream: { idleTimeoutMs: 600000 },
});

function fail(status) { throw Object.assign(new Error(status), { status }); }
function hasProjectContext(dir) {
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git")) || fs.existsSync(path.join(dir, "AGENTS.md"))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function privateWrite(file, contents) { fs.writeFileSync(file, contents, { mode: 0o600, flag: "wx" }); }
function atomicJson(file, value) {
  const temporary = file + ".writing";
  privateWrite(temporary, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(temporary, file);
}

function readRawStream(file) {
  const compressed = fs.readFileSync(file);
  const options = { maxOutputLength: MAX_BYTES };
  try {
    return { complete: true, data: zlib.gunzipSync(compressed, options), compressed_bytes: compressed.length };
  } catch {
    // A killed writer can leave a readable prefix without a gzip trailer.
    let data;
    try { data = zlib.gunzipSync(compressed, { ...options, finishFlush: zlib.constants.Z_SYNC_FLUSH }); }
    catch { data = Buffer.alloc(0); }
    return { complete: false, data, compressed_bytes: compressed.length };
  }
}

function openRawStream(file, { flushBytes = 1024 * 1024, flushMs = 5000, onError } = {}) {
  const fd = fs.openSync(file, "wx", 0o600);
  const gzip = zlib.createGzip();
  const output = fs.createWriteStream(null, { fd });
  const closed = new Promise(resolve => output.once("close", resolve));
  const hash = createHash("sha256");
  let bytes = 0, pending = 0, failed = false, result;
  const timer = setInterval(flush, flushMs);
  timer.unref();

  function failStream(error) {
    if (failed) return;
    failed = true;
    clearInterval(timer);
    gzip.destroy();
    output.destroy();
    onError?.(error);
  }
  gzip.on("error", failStream);
  output.on("error", failStream);
  gzip.pipe(output);

  function flush() {
    if (!pending || failed || result) return;
    pending = 0;
    gzip.flush(zlib.constants.Z_SYNC_FLUSH);
  }
  function write(buffer) {
    if (failed || result) return;
    bytes += buffer.length;
    hash.update(buffer);
    for (let offset = 0; offset < buffer.length;) {
      const size = Math.min(flushBytes - pending, buffer.length - offset);
      gzip.write(buffer.subarray(offset, offset + size));
      offset += size;
      pending += size;
      if (pending === flushBytes) flush();
    }
  }
  function finish() {
    if (result) return result;
    clearInterval(timer);
    result = closed.then(() => {
      const sha256 = hash.digest("hex");
      const record = { file: RAW_STDOUT, bytes, sha256, compressed_bytes: output.bytesWritten, complete: false };
      try {
        const read = readRawStream(file);
        record.compressed_bytes = read.compressed_bytes;
        record.complete = !failed && read.complete && read.data.length === bytes &&
          createHash("sha256").update(read.data).digest("hex") === sha256;
      } catch (error) { failStream(error); }
      return record;
    });
    if (!failed) gzip.end();
    return result;
  }
  return { write, finish };
}

function decodeInputBytes(bytes) {
  if (!bytes.length || bytes.includes(0)) fail("input_error");
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { fail("input_error"); }
}

// The durable worker sends the SAME verified raw byte buffers through stdin.
// Never reread a mutable job input path after request verification. Missing,
// altered or truncated handoff data fails before version probing or CLI launch.
async function readSealedJobInputs(args) {
  if (process.env.ZCODE_JOB_SEALED_INPUT_V1 !== "1") return null;
  const expected = process.env.ZCODE_JOB_REQUEST_SHA256;
  if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) fail("input_error");
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 48 * 1024 * 1024) fail("input_error");
    chunks.push(chunk);
  }
  if (!length) fail("input_error");
  let message;
  try {
    message = strictJson(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch { fail("input_error"); }
  if (!message || message.format !== 1 || message.request_sha256 !== expected ||
      !Array.isArray(message.inputs) || message.inputs.length !== (args.ids ? 2 : 1)) fail("input_error");
  const load = (name, file) => {
    const entries = message.inputs.filter(item => item && item.name === name);
    if (entries.length !== 1) fail("input_error");
    const item = entries[0];
    if (item.file !== file || typeof item.data_base64 !== "string" ||
        !/^(?:[a-zA-Z0-9+/]{4})*(?:[a-zA-Z0-9+/]{2}==|[a-zA-Z0-9+/]{3}=)?$/.test(item.data_base64) ||
        !Number.isSafeInteger(item.bytes) || item.bytes < 1 ||
        typeof item.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(item.sha256)) fail("input_error");
    const bytes = Buffer.from(item.data_base64, "base64");
    if (bytes.toString("base64") !== item.data_base64 || bytes.length !== item.bytes ||
        createHash("sha256").update(bytes).digest("hex") !== item.sha256) fail("input_error");
    return { bytes, sha256: item.sha256 };
  };
  const prompt = load("prompt.txt", args.prompt);
  const ids = args.ids ? load("evidence-ids.json", args.ids) : null;
  return {
    material: decodeInputBytes(prompt.bytes),
    ids: ids ? validateIds(strictJson(decodeInputBytes(ids.bytes))) : null,
    materialBuffer: prompt.bytes,
    idsBuffer: ids?.bytes,
    request_sha256: expected,
    input_sha256: {
      "prompt.txt": prompt.sha256,
      ...(ids ? { "evidence-ids.json": ids.sha256 } : {}),
    },
    input_bytes: {
      "prompt.txt": prompt.bytes.length,
      ...(ids ? { "evidence-ids.json": ids.bytes.length } : {}),
    },
  };
}
// Hash the file with CRLF normalized to LF. Repositories checked out on Windows
// carry CRLF line endings while the same file checked out on macOS carries LF;
// hashing raw bytes would make one platform's release manifest fail the other
// platform's install check. Normalizing keeps a single manifest valid on both.
function hashFile(file) {
  const content = fs.readFileSync(file).toString("utf8").replace(/\r\n/g, "\n");
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function checkInstall() {
  const root = fs.realpathSync(path.join(__dirname, ".."));
  const marker = path.join(root, ".zcode-release.json");
  if (!fs.existsSync(marker)) return;
  if (fs.lstatSync(marker).isSymbolicLink()) fail("install_mismatch");
  const manifest = strictJson(fs.readFileSync(marker, "utf8"));
  const required = ["SKILL.md", "scripts/zcode-chat.js", "scripts/zcode-run.js", "scripts/zcode-batch.js", "scripts/request-budget.js", "scripts/request-budget-preload.cjs", "scripts/review.js", "references/review-v1.schema.json"];
  if (manifest.format !== 1 || !manifest.files || !required.every(name => Object.hasOwn(manifest.files, name))) fail("install_mismatch");
  for (const [relative, digest] of Object.entries(manifest.files)) {
    const parts = relative.split("/");
    if (parts.some(part => !/^[A-Za-z0-9_.-]+$/.test(part) || part === "." || part === "..")) fail("install_mismatch");
    let file = root;
    for (const part of parts) { file = path.join(file, part); if (fs.lstatSync(file).isSymbolicLink()) fail("install_mismatch"); }
    if (hashFile(file) !== digest) fail("install_mismatch");
  }
}

function findCli(explicit, env = process.env) {
  if (explicit) return fs.realpathSync(explicit);
  for (const directory of (env.PATH || "").split(path.delimiter)) {
    if (!directory) continue;
    for (const name of process.platform === "win32" ? ["zcode.exe", "zcode.cmd", "zcode"] : ["zcode"]) {
      const file = path.resolve(directory, name);
      try {
        // A directory on PATH is not a launcher. On Windows an application
        // install directory can share the CLI's name, and accessSync would
        // accept it because a directory is also "executable".
        if (!fs.statSync(file).isFile()) continue;
        fs.accessSync(file, fs.constants.X_OK);
        return fs.realpathSync(file);
      } catch {}
    }
  }
  fail("cli_missing");
}

function resolveLaunch(cli, originalHome = os.homedir()) {
  if (/\.(cjs|mjs|js)$/i.test(cli)) return { command: process.execPath, prefix: [cli], entry: cli };
  // Windows npm shim (.cmd/.bat): read the batch text and resolve the JS
  // entry it launches. The batch file itself is never handed to a shell.
  if (/\.(cmd|bat)$/i.test(cli)) {
    const entry = resolveWindowsShim(cli);
    return { command: process.execPath, prefix: [entry], entry };
  }
  const fd = fs.openSync(cli, "r");
  const header = Buffer.alloc(4096);
  const length = fs.readSync(fd, header, 0, header.length, 0);
  fs.closeSync(fd);
  const text = header.subarray(0, length).toString("utf8");
  if (!text.startsWith("#!")) return { command: cli, prefix: [], entry: cli };
  if (/^#![^\n]*\bnode(?:\s|$)/.test(text)) return { command: process.execPath, prefix: [cli], entry: cli };
  // 本机 mise launcher 依赖 HOME；在隔离 HOME 前解析实际 bundle，不执行任意 shell。
  const match = text.match(/^#!\/bin\/sh\r?\nexec mise exec node@[0-9.]+ -- node "\$HOME\/([^"\r\n]+\/zcode\.cjs)" "\$@"\s*$/);
  if (match && length !== header.length) {
    const entry = fs.realpathSync(path.resolve(originalHome, match[1]));
    return { command: process.execPath, prefix: [entry], entry };
  }
  // POSIX-style npm shim: a shell script that ends up running a JS file.
  const shim = text.match(/node_modules[\\/]([^"\r\n]+?)[\\/]bin[\\/]([^"\r\n]+?\.js)/);
  if (shim) {
    const entry = resolveShimEntry(path.dirname(cli), shim[1], shim[2]);
    return { command: process.execPath, prefix: [entry], entry };
  }
  fail("unsupported_launcher");
}

// Resolve the JS entry a Windows npm shim launches. Only the documented npm
// shim shape is accepted; anything else stays unsupported rather than being
// handed to a shell.
function resolveWindowsShim(cli) {
  let text;
  try { text = fs.readFileSync(cli, "utf8"); }
  catch { fail("unsupported_launcher"); }
  const match = text.match(/node_modules[\\/]([^"\r\n]+?)[\\/]bin[\\/]([^"\r\n]+?\.js)/);
  if (!match) fail("unsupported_launcher");
  return resolveShimEntry(path.dirname(cli), match[1], match[2]);
}

// An npm global install keeps the shim and node_modules side by side, so the
// package root is the shim's own directory.
function resolveShimEntry(directory, packageName, scriptName) {
  let entry;
  try { entry = fs.realpathSync(path.resolve(directory, "node_modules", packageName, "bin", scriptName)); }
  catch { fail("unsupported_launcher"); }
  if (!fs.statSync(entry).isFile()) fail("unsupported_launcher");
  return entry;
}

// Resolve overrides before the native process switches cwd to work/.
function providerConfigPath(env = process.env) {
  const file = env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ||
    path.join(env.ZCODE_DATA_BASE_DIR || os.homedir(), ".zcode/v2/provider_config.json");
  return path.isAbsolute(file) ? file : path.resolve(file);
}

function isolatedEnv(home, env = process.env) {
  const childEnv = {};
  const allowed = /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|LANG|LC_ALL|LC_CTYPE|TERM|SSL_CERT_FILE|SSL_CERT_DIR)$/i;
  for (const [key, value] of Object.entries(env)) if (allowed.test(key)) childEnv[key] = value;
  // Only the provider/credential data root is shared; no credential contents are copied or logged.
  const dataBase = env.ZCODE_DATA_BASE_DIR || os.homedir();
  return {
    ...childEnv, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config"),
    ZCODE_DATA_BASE_DIR: dataBase, ZCODE_MODEL_RETRY_MAX_RETRIES: "0",
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: providerConfigPath(env),
    ZCODE_STORAGE_DIR: path.join(home, ".zcode/cli"), ZCODE_LOG_DIR: path.join(home, "logs"),
    ZCODE_SESSION_DB_PATH: path.join(home, "sessions.db"),
    ...Object.fromEntries(["ZCODE_HTTP_PROXY", "ZCODE_NO_PROXY", "ZCODE_AGENT_CA_CERT"].filter(key => env[key]).map(key => [key, env[key]])),
  };
}

// Only call this after verifying the native bundle. Never echo raw CLI output.
function probeVersion(launch, env = process.env, run = spawnSync) {
  const start = performance.now();
  const result = run(launch.command, [...launch.prefix, "--version"], {
    env, encoding: "utf8", timeout: VERSION_TIMEOUT_MS, killSignal: "SIGKILL",
    maxBuffer: 4096, shell: false, windowsHide: true,
  });
  const raw = result.stdout?.trim() || "";
  const match = /^(?:zcode-app-cli [^\r\n]+\r?\nzcode-runtime |zcode(?:-runtime)? )?(\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?)$/.exec(raw);
  const version = match?.[1] ?? null;
  const reason = result.error?.code === "ETIMEDOUT" ? "cli_version_timeout"
    : result.error || result.signal || result.status !== 0 ? "cli_version_failed"
    : !version ? "cli_version_unreadable"
    : version !== SUPPORTED_CLI ? "unsupported_cli" : null;
  return { ok: reason === null, reason, version, timeout_ms: VERSION_TIMEOUT_MS,
    elapsed_ms: Math.round(performance.now() - start), exit_code: result.status ?? null,
    signal: result.signal ?? null, error_code: result.error?.code ?? null };
}

function preflightRequestBudget(env = process.env, { checkVersion = false } = {}) {
  try {
    checkInstall();
    if (env.ZCODE_HTTP_PROXY || env.ZCODE_AGENT_CA_CERT) {
      return { ok: false, request_limit: 1, reason: "proxy_output_limit_unverified" };
    }
    const launch = resolveLaunch(findCli(undefined, env), env.HOME || os.homedir());
    const policy = require("./request-budget.js").prepare(launch);
    if (checkVersion) {
      const version_probe = probeVersion(launch, env);
      return { ok: version_probe.ok, request_limit: 1, entry_sha256: policy.entry_sha256,
        reason: version_probe.reason, version_probe };
    }
    return { ok: true, request_limit: 1, entry_sha256: policy.entry_sha256 };
  } catch (error) {
    return { ok: false, request_limit: 1, reason: error.status || "request_budget_unavailable" };
  }
}

function setupMacKeychain(home, platform = process.platform, run = spawnSync, onLinked = () => {}) {
  if (platform !== "darwin") return null;
  // Security.framework follows the child's HOME to find its default login keychain.
  // Link the already authorized default store; never copy it or change OS defaults.
  const result = run("/usr/bin/security", ["default-keychain", "-d", "user"], {
    encoding: "utf8", timeout: 10000, maxBuffer: 8192, shell: false,
  });
  if (result.status !== 0) fail("auth_environment_error");
  let keychain;
  try {
    keychain = JSON.parse(result.stdout.trim());
    if (typeof keychain !== "string" || !path.isAbsolute(keychain)) fail("auth_environment_error");
    keychain = fs.realpathSync(keychain);
    if (!fs.statSync(keychain).isFile()) fail("auth_environment_error");
    fs.accessSync(keychain, fs.constants.R_OK);
    const directory = path.join(home, "Library", "Keychains");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, "login.keychain-db");
    const parent = fs.realpathSync(directory);
    fs.symlinkSync(keychain, file);
    const link = { file, parent, target: keychain, identity: null };
    onLinked(link);
    link.identity = fs.lstatSync(file, { bigint: true });
  } catch { fail("auth_environment_error"); }
  return "existing-default-keychain-link";
}

function removeAuthLink(link) {
  if (!link) return null;
  if (!link.identity) return false;
  try {
    if (fs.realpathSync(path.dirname(link.file)) !== link.parent) return false;
    const stat = fs.lstatSync(link.file, { bigint: true });
    if (!stat.isSymbolicLink() || stat.dev !== link.identity.dev || stat.ino !== link.identity.ino ||
        fs.readlinkSync(link.file) !== link.target) return false;
    fs.unlinkSync(link.file);
    return true;
  } catch { return false; }
}

function numericCode(value) {
  const code = typeof value === "string" || typeof value === "number" ? String(value) : "";
  return /^[0-9]{1,10}$/.test(code) ? Number(code) : null;
}

function sameTurn(left, right) {
  return left && ["sessionId", "turnId", "traceId"].every(key =>
    typeof right[key] === "string" && right[key] !== "" && left[key] === right[key]);
}

function providerFailure(payload) {
  const http = numericCode(payload.statusCode);
  const headers = payload.responseHeaders;
  const retryHeader = headers && typeof headers === "object" && !Array.isArray(headers)
    ? Object.entries(headers).find(([key]) => key.toLowerCase() === "retry-after") : undefined;
  return {
    http_status: http >= 100 && http <= 599 ? http : null,
    provider_error_code: numericCode(payload.providerErrorCode),
    rate_limited: payload.errorCode === "model_rate_limited",
    retryable: typeof payload.retryable === "boolean" ? payload.retryable : null,
    retry_after_present: Boolean(retryHeader),
    retry_after_seconds: numericCode(retryHeader?.[1]),
  };
}

class EventParser {
  constructor() {
    this.events = []; this.result = null; this.completeTurn = null;
    this.models = []; this.reasons = []; this.requests = 0;
    this.modelRequest = null; this.failedRequest = null; this.providerFailure = null;
    this.mainStart = null;
  }
  accept(line) {
    if (!line.trim()) return;
    const event = strictJson(line);
    if (!event || typeof event.type !== "string" || this.result) fail("schema_mismatch");
    const payload = event.payload || {};
    if (event.type === "tool.updated" || event.type.startsWith("permission.") || event.type.startsWith("workflow.")) fail("policy_violation");
    if (event.type === "turn.failed") {
      const code = numericCode(payload.error?.code ?? payload.code);
      const directHttp = [401, 403, 429].includes(code) ? code : null;
      const prior = sameTurn(this.failedRequest?.event, event) ? this.failedRequest.failure : null;
      // A terminal code can be provider-specific. Treat it as corroboration
      // only when it matches the same model request's structured failure.
      const bound = prior && (code === null || code === prior.provider_error_code ||
        (directHttp !== null && directHttp === prior.http_status)) ? prior : null;
      const http = directHttp ?? bound?.http_status ?? null;
      if (http !== null || bound) this.providerFailure = { ...bound, http_status: http, terminal_error_code: code };
      fail([401, 403].includes(http) ? "auth_error" : http === 429 ? "quota_error" : "cli_error");
    }
    // ModelRequest and ModelNetworkStatus share session.updated and model IDs.
    // Only ModelRequest carries messageCount/iteration; network events have no toolCount.
    if (event.type === "session.updated" && Object.hasOwn(payload, "messageCount") && Object.hasOwn(payload, "iteration")) {
      if (typeof payload.modelId !== "string" || typeof payload.providerId !== "string" || !payload.modelId.trim() || !payload.providerId.trim()) fail("schema_mismatch");
      if (payload.toolCount !== 0) fail("policy_violation");
      this.requests++;
      if (this.requests > 1) fail("request_budget_exceeded");
      this.models.push({ provider: payload.providerId, model: payload.modelId });
      this.modelRequest = event;
    }
    if (event.type === "session.updated" && payload.type === "model_request_started" &&
        payload.querySource === "main_turn" && !this.mainStart) this.mainStart = event;
    if (event.type === "session.updated" && payload.type === "model_request_failed" &&
        payload.querySource === "main_turn" && sameTurn(this.modelRequest, event) &&
        payload.providerId === this.modelRequest.payload.providerId && payload.modelId === this.modelRequest.payload.modelId) {
      this.failedRequest = { event, failure: providerFailure(payload) };
    }
    if (event.type === "session.updated" && payload.querySource === "main_turn" && typeof payload.stopReason === "string") {
      if (payload.toolCallCount !== 0) fail("policy_violation");
      this.reasons.push(payload.stopReason);
    }
    if (event.type === "turn.completed") {
      if (this.completeTurn) fail("schema_mismatch");
      if (payload.toolCallCount !== 0) fail("policy_violation");
      if (payload.resultType !== "success") fail("schema_mismatch");
      this.completeTurn = event;
    }
    if (event.type === "result") this.result = event;
    else this.events.push({ sessionId: event.sessionId, turnId: event.turnId });
  }
  reasoningLevels() {
    const start = this.mainStart;
    const reasoning = start && (start === this.modelRequest || (this.modelRequest && sameTurn(start, this.modelRequest)))
      ? start.payload.modelCall?.reasoning : null;
    const level = value => typeof value === "string" && value.trim() ? value : null;
    return { requested_reasoning_level: level(reasoning?.requestedLevel),
      effective_reasoning_level: level(reasoning?.effectiveLevel) };
  }
  finish() {
    if (this.requests > 1) fail("request_budget_exceeded");
    const result = this.result;
    if (!result || !this.completeTurn || !this.requests || !result.sessionId || !result.turnId || !result.traceId ||
        typeof result.response !== "string" || !result.response.trim() || result.projection?.status !== "idle" ||
        (result.usage != null && (typeof result.usage !== "object" || Array.isArray(result.usage))) ||
        this.completeTurn.turnId !== result.turnId || this.completeTurn.payload.response !== result.response ||
        this.events.some(event => event.sessionId !== result.sessionId || (event.turnId && event.turnId !== result.turnId))) fail("schema_mismatch");
    const models = [...new Set(this.models.map(model => JSON.stringify(model)))].map(model => JSON.parse(model));
    if (models.length !== 1 || !this.reasons.length) fail("schema_mismatch");
    const stop = this.reasons.at(-1);
    const truncated = this.reasons.some(reason => ["length", "max_tokens"].includes(reason));
    if (!["stop", "end_turn", "stop_sequence", "length", "max_tokens"].includes(stop)) fail("schema_mismatch");
    return {
      text: result.response, provider: models[0].provider, model: models[0].model,
      ...this.reasoningLevels(),
      model_identity_source: "runtime.model_request", stop_reason: stop, truncated, complete: !truncated,
      session_id: result.sessionId, trace_id: result.traceId, turn_id: result.turnId, usage: result.usage ?? null,
      tool_requests: 0, tool_calls: 0,
    };
  }
}

async function terminateTree(child) {
  if (!child.pid) return true;
  if (process.platform === "win32") {
    // A process that already exited cannot be killed and taskkill reports it as
    // not found. Probe first so a normally finished request is recorded as
    // confirmed cleanup rather than an unresolved cleanup gap.
    try { process.kill(child.pid, 0); } catch (error) { if (error.code === "ESRCH") return true; }
    const result = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { encoding: "utf8", shell: false, stdio: ["ignore", "pipe", "pipe"] });
    if (result.status === 0) return true;
    const output = `${result.stdout || ""}${result.stderr || ""}`;
    if (/could not be found|not found/i.test(output)) return true;
    return null;
  }
  try { process.kill(-child.pid, "SIGTERM"); } catch (error) { return error.code === "ESRCH"; }
  await new Promise(resolve => setTimeout(resolve, 200));
  try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") return false; }
  await new Promise(resolve => setTimeout(resolve, 50));
  try { process.kill(-child.pid, 0); return false; } catch (error) { return error.code === "ESRCH"; }
}

// Resolve the CLI permission mode. ZCODE_CLI_MODE wins when set and must name
// a mode the CLI supports; otherwise the platform default applies, so the same
// wrapper keeps the mode each platform was accepted with.
function resolveMode(env = process.env, platform = process.platform) {
  const override = env.ZCODE_CLI_MODE;
  if (override !== undefined && override !== "") {
    if (!CLI_MODES.includes(override)) fail("usage_error");
    return override;
  }
  return DEFAULT_MODE[platform] || "plan";
}

function parseArgs(argv) {
  const args = { mode: "chat", timeout: DEFAULT_TIMEOUT_SECONDS, maxOutputTokens: 524288 };
  const names = { "--prompt-file": "prompt", "--mode": "mode", "--evidence-ids-file": "ids", "--cli-path": "cli", "--output-dir": "output", "--timeout-seconds": "timeout", "--observed-input-file": "observed", "--max-output-tokens": "maxOutputTokens",
    "--provider": "provider", "--model": "model", "--reasoning-level": "reasoning" };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const key = names[argv[i]];
    if (!key || seen.has(key) || !argv[i + 1]) fail("usage_error");
    seen.add(key); args[key] = argv[++i];
  }
  args.timeout = Number(args.timeout);
  if (!/^[1-9][0-9]{0,5}$/.test(String(args.maxOutputTokens)) || Number(args.maxOutputTokens) > 524288) fail("usage_error");
  args.maxOutputTokens = Number(args.maxOutputTokens);
  if (!args.prompt || !["chat", "review", "challenge"].includes(args.mode) || !(args.timeout > 0 && args.timeout <= 21600) ||
      (args.mode !== "chat" && !args.ids) || (args.mode === "chat" && args.ids)) fail("usage_error");
  // All three or none: the CLI answers an incomplete selection by silently
  // choosing another model, so nothing is filled in here.
  const { provider, model, reasoning, ...rest } = args;
  if ([provider, model, reasoning].every(value => value === undefined)) return rest;
  const pin = modelPin({ providerId: provider, modelId: model, reasoningLevel: reasoning });
  if (!pin) fail("usage_error");
  return { ...rest, pin };
}

function acquireReleaseLease() {
  const root = path.resolve(__dirname, "../..");
  if (fs.existsSync(path.join(root, ".zmx-release"))) {
    require("../../zcode-mmx-review/scripts/release-lease.js").acquire(root);
  }
}

async function main(argv, deps = {}) {
  if (argv.length === 1 && argv[0] === "--version") return { status: "version", version: VERSION };
  if (!argv.length || (argv.length === 1 && argv[0] === "--help")) return { status: "usage", usage: `node zcode-chat.js --prompt-file FILE [--mode chat|review|challenge --evidence-ids-file FILE] [--output-dir NEW_DIR] [--timeout-seconds ${DEFAULT_TIMEOUT_SECONDS}] [--max-output-tokens N] [--provider ID --model ID --reasoning-level LEVEL] [--cli-path EXECUTABLE]` };
  const receipt = { status: "input_error", cli_invoked: false, exit_code: null, signal: null, complete: false, model: null, stop_reason: null, truncated: null, usage: null, review_gate: "NOT_EVALUATED" };
  // Private receipt only: relative observations, not provider time or release gates.
  // null means the phase was never observed; equal timestamps can round together.
  const started = performance.now();
  const phaseTimings = {
    version_probe_started: null, version_probe_finished: null, child_spawn_requested: null,
    first_stdout_data: null, request_event_parsed: null, result_event_parsed: null,
    child_exit: null, stdio_close: null, cleanup_started: null, cleanup_finished: null,
    receipt_ready: null,
  };
  const mark = phase => {
    if (phaseTimings[phase] === null) phaseTimings[phase] = Math.round(performance.now() - started);
  };
  const observeCleanup = async child => {
    mark("cleanup_started");
    try { return await terminateTree(child); }
    finally { mark("cleanup_finished"); }
  };
  let child, finishStreams;
  let directory, authLink;
  let budgetDir, budgetPolicy, parser;
  let signalCancelled = false;
  const onEarlySignal = () => { signalCancelled = true; };
  process.on("SIGINT", onEarlySignal);
  process.on("SIGTERM", onEarlySignal);
  try {
    try { acquireReleaseLease(); } catch (error) { fail(error.reason ?? "release_state_invalid"); }
    try { checkInstall(); } catch { fail("install_mismatch"); }
    const args = parseArgs(argv);
    receipt.timeout_seconds = args.timeout;
    const { pin } = args;
    if (pin) receipt.model_override = { provider_id: pin.providerId, model_id: pin.modelId, reasoning_level: pin.reasoningLevel };
    const sealed = await readSealedJobInputs(args);
    const rawMaterial = sealed ? sealed.materialBuffer : fs.readFileSync(args.prompt);
    const material = sealed ? sealed.material : decodeInputBytes(rawMaterial);
    const materialBytes = sealed ? sealed.input_bytes["prompt.txt"] : rawMaterial.length;
    const materialSha256 = sealed ? sealed.input_sha256["prompt.txt"] :
      createHash("sha256").update(rawMaterial).digest("hex");
    const rawIds = sealed ? sealed.idsBuffer : (args.ids ? fs.readFileSync(args.ids) : null);
    const ids = sealed ? sealed.ids : (rawIds ? validateIds(strictJson(decodeInputBytes(rawIds))) : null);
    if (sealed) {
      receipt.job_request_sha256 = sealed.request_sha256;
      receipt.job_input_sha256 = sealed.input_sha256;
    }
    const cancelMarker = process.env.ZCODE_CANCEL_REQUEST_FILE;
    const cancellationRequested = () => signalCancelled || Boolean(cancelMarker && fs.existsSync(cancelMarker));
    if (cancellationRequested()) fail("cancelled");
    const prompt = buildPrompt(material, args.mode, ids);
    const renderedPromptBytes = Buffer.from(prompt, "utf8");
    const renderedPromptSha256 = createHash("sha256").update(renderedPromptBytes).digest("hex");
    const cli = findCli(args.cli);
    const launch = resolveLaunch(cli);
    const budget = require("./request-budget.js");
    budgetPolicy = { ...budget.prepare(launch), max_output_tokens: args.maxOutputTokens, ...(pin ? { model_override: true } : {}) };
    const mode = (deps.resolveMode || resolveMode)();
    mark("version_probe_started");
    try { receipt.version_probe = probeVersion(launch); }
    finally { mark("version_probe_finished"); }
    receipt.cli_version = receipt.version_probe.version;
    await new Promise(resolve => setImmediate(resolve));
    if (cancellationRequested()) fail("cancelled");
    if (!receipt.version_probe.ok) fail(receipt.version_probe.reason);
    if (args.output) {
      const candidate = path.resolve(args.output);
      fs.mkdirSync(candidate, { mode: 0o700 });
      directory = candidate;
    } else directory = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-text-"));
    fs.chmodSync(directory, 0o700);
    receipt.artifacts_dir = directory;
    const progress = phase => atomicJson(path.join(directory, "progress.json"), {
      phase, wrapper_pid: process.pid, cli_pid: child?.pid ?? null,
      updated_at: new Date().toISOString(), model: receipt.model,
      status: "running", complete: false,
    });
    progress("preparing");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-home-"));
    fs.chmodSync(home, 0o700);
    const work = path.join(fs.realpathSync(home), "work");
    fs.mkdirSync(path.join(home, ".zcode/cli"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(work, { mode: 0o700 });
    // The CLI sends the nearest AGENTS.md and git status above its cwd, so it must not run in the evidence directory.
    // The temp root can sit inside a project too: a dead gitfile ends both searches here.
    if (hasProjectContext(work)) privateWrite(path.join(work, ".git"), "gitdir: none\n");
    privateWrite(path.join(home, ".zcode/cli/config.json"), JSON.stringify(RUNTIME_CONFIG));
    receipt.auth_environment = (deps.setupMacKeychain || setupMacKeychain)(home, undefined, undefined,
      link => { authLink = link; });
    privateWrite(path.join(directory, "prompt.txt"), prompt);
    privateWrite(path.join(directory, "launch.json"), JSON.stringify({
      wrapper_version: VERSION, cli_version: receipt.cli_version, scratch_home: home,
      launcher: cli, entry: launch.entry, entry_sha256: hashFile(launch.entry),
      runtime: launch.command, mode, denied_tools: DENIED_TOOLS,
      timeout_seconds: args.timeout, shared_auth_data: true, model_override: receipt.model_override,
      material_bytes: materialBytes, material_sha256: materialSha256,
      rendered_prompt_bytes: renderedPromptBytes.length,
      rendered_prompt_sha256: renderedPromptSha256,
    }, null, 2));
    const attachedFile = path.join(work, "attached-material.txt");
    privateWrite(attachedFile, renderedPromptBytes);
    // Fail before CLI spawn if the private attachment does not match the exact
    // rendered prompt. Never fall back to placing the body in --prompt argv.
    const attachmentBytes = fs.readFileSync(attachedFile);
    if (!attachmentBytes.equals(renderedPromptBytes)) fail("input_error");
    if (args.observed) {
      privateWrite(args.observed, JSON.stringify({
        side: "zcode", argv, env_keys: Object.keys(process.env).sort(),
        prompt_file_b64: rawMaterial.toString("base64"),
        evidence_ids_file_b64: rawIds?.toString("base64"),
        delivery: { method: "attachment", prompt_sha256: createHash("sha256").update(attachmentBytes).digest("hex") },
      }) + "\n");
    }
    let pending = "", bytes = 0, limitReached = false, problem = null, termination, stderrFd;
    const stop = status => {
      if (problem) return;
      problem = status;
      if (child) termination = observeCleanup(child);
    };
    const reserve = data => {
      if (limitReached) return false;
      if (bytes + data.length > MAX_BYTES) {
        limitReached = true;
        stop("output_limit");
        return false;
      }
      bytes += data.length;
      return true;
    };
    const raw = openRawStream(path.join(directory, RAW_STDOUT), { onError: () => stop("io_error") });
    finishStreams = async () => {
      receipt.raw_stdout = await raw.finish();
      if (!receipt.raw_stdout.complete) stop("io_error");
      if (stderrFd !== undefined) {
        try { fs.closeSync(stderrFd); } catch { stop("io_error"); }
      }
    };
    stderrFd = fs.openSync(path.join(directory, "stderr.log"), "wx", 0o600);
    parser = new EventParser();
    const accept = line => {
      parser.accept(line);
      if (parser.requests) mark("request_event_parsed");
      if (parser.result) mark("result_event_parsed");
    };
    const decoder = new TextDecoder("utf-8", { fatal: true });
    budgetDir = path.join(directory, "request-budget");
    fs.mkdirSync(budgetDir, { mode: 0o700 });
    const cliArgs = ["--require", budgetPolicy.preload, ...launch.prefix, "--prompt", args.mode === "chat" ? ATTACHED_PROMPT : ATTACHED_REVIEW, "--attach", attachedFile,
      "--cwd", work, "--mode", mode, "--output-format", "stream-json",
      "--workflow-mode", "disabled", "--toolsearch-mode", "off",
      "--disallowed-tools", DENIED_TOOLS.join(","), "--no-color"];
    if (cancellationRequested()) fail("cancelled");
    const childEnv = { ...isolatedEnv(home), ZCODE_WRAPPER_ENTRY_SHA256: budgetPolicy.entry_sha256,
      ZCODE_WRAPPER_BUDGET_DIR: budgetDir, ZCODE_WRAPPER_OUTPUT_LIMIT: String(args.maxOutputTokens) };
    // Only this call's own arguments decide the model, never an inherited pin.
    delete childEnv.ZCODE_WRAPPER_MODEL_OVERRIDE;
    if (pin) childEnv.ZCODE_WRAPPER_MODEL_OVERRIDE = JSON.stringify(pin);
    mark("child_spawn_requested");
    child = spawn(launch.command, cliArgs, { cwd: work, env: childEnv, shell: false, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    receipt.cli_invoked = Boolean(child.pid);
    child.once("exit", () => mark("child_exit"));
    progress("running");
    const timeout = setTimeout(() => stop("timeout"), args.timeout * 1000);
    const onSignal = () => stop("cancelled");
    process.once("SIGINT", onSignal); process.once("SIGTERM", onSignal);
    child.stdout.on("data", data => {
      mark("first_stdout_data");
      if (!reserve(data)) return;
      try {
        raw.write(data);
        if (problem) return;
        pending += decoder.decode(data, { stream: true });
        let newline;
        while ((newline = pending.indexOf("\n")) >= 0) { accept(pending.slice(0, newline)); pending = pending.slice(newline + 1); }
        if (!receipt.model && parser.models.length) {
          Object.assign(receipt, parser.models[0], { model_identity_source: "runtime.model_request" });
          progress("streaming");
        }
      } catch (error) { stop(error.status || (/^E[A-Z]+$/.test(error.code || "") ? "io_error" : "schema_mismatch")); }
    });
    child.stderr.on("data", data => {
      if (!reserve(data)) return;
      try { fs.writeSync(stderrFd, data); }
      catch { stop("io_error"); }
    });
    const result = await new Promise(resolve => {
      child.once("error", () => { stop("cli_error"); });
      child.once("close", (code, signal) => {
        mark("stdio_close");
        resolve({ code, signal });
      });
    });
    clearTimeout(timeout);
    process.removeListener("SIGINT", onSignal); process.removeListener("SIGTERM", onSignal);
    await finishStreams();
    receipt.exit_code = result.code; receipt.signal = result.signal;
    receipt.cleanup_confirmed = await (termination || observeCleanup(child));
    const identities = [...new Set(parser.models.map(model => JSON.stringify(model)))];
    if (identities.length === 1) Object.assign(receipt, JSON.parse(identities[0]), { model_identity_source: "runtime.model_request" });
    else { receipt.model = null; receipt.model_identity_source = null; }
    if (typeof parser.result?.response === "string") receipt.text = parser.result.response;
    if (parser.reasons.length) {
      receipt.stop_reason = parser.reasons.at(-1);
      receipt.truncated = parser.reasons.some(reason => ["length", "max_tokens"].includes(reason));
    }
    const blockedReason = budget.observation(budgetDir, budgetPolicy, parser.requests).blocked_reason;
    if (blockedReason) fail(blockedReason);
    if (problem) fail(problem);
    pending += decoder.decode();
    if (pending.trim()) accept(pending);
    if (result.code !== 0 || result.signal) fail("cli_error");
    Object.assign(receipt, parser.finish());
    const observedBudget = budget.observation(budgetDir, budgetPolicy, parser.requests);
    if (!observedBudget.verified || observedBudget.attempts !== 1 || observedBudget.blocked || !observedBudget.output_limit_verified) fail("request_budget_unverified");
    if (pin && (receipt.provider !== pin.providerId || receipt.model !== pin.modelId ||
        receipt.requested_reasoning_level !== pin.reasoningLevel || !observedBudget.model_override.wire_model_verified)) fail("model_override_mismatch");
    if (receipt.cleanup_confirmed === false) fail("cleanup_error");
    if (!receipt.complete) fail("incomplete");
    if (args.mode !== "chat") {
      try { Object.assign(receipt, validateReview(receipt.text, ids)); }
      catch (error) {
        // Keep the validator's reason (duplicate key, unknown evidence ID, JSON syntax…)
        // next to the already-stored raw text so failed reviews can be triaged, not blindly retried.
        receipt.review_error = String(error?.message ?? "review validation failed").slice(0, 300);
        fail("review_schema_mismatch");
      }
    }
    receipt.status = "ok";
  } catch (error) {
    receipt.status = error.status || (error.code === "ENOENT" ? "file_missing" : "input_error");
    receipt.complete = false;
    receipt.review_gate = "NOT_EVALUATED";
    if (child?.pid && child.exitCode === null && child.signalCode === null) receipt.cleanup_confirmed = await observeCleanup(child);
  } finally {
    if (finishStreams && !receipt.raw_stdout) await finishStreams();
    receipt.auth_link_removed = removeAuthLink(authLink);
  }
  Object.assign(receipt, parser?.reasoningLevels() ?? { requested_reasoning_level: null, effective_reasoning_level: null });
  if (parser?.providerFailure) receipt.provider_failure = parser.providerFailure;
  if (budgetDir) receipt.native_request_budget = require("./request-budget.js").observation(budgetDir, budgetPolicy, parser?.requests ?? 0);
  mark("receipt_ready");
  receipt.phase_timings_ms = { ...phaseTimings };
  if (directory) {
    try {
      atomicJson(path.join(directory, "progress.json"), { phase: "finished", wrapper_pid: process.pid, cli_pid: child?.pid ?? null, updated_at: new Date().toISOString(), status: receipt.status, complete: receipt.complete });
      atomicJson(path.join(directory, "receipt.json"), receipt);
    }
    catch { receipt.status = "io_error"; receipt.complete = false; receipt.review_gate = "NOT_EVALUATED"; }
  }
  process.removeListener("SIGINT", onEarlySignal);
  process.removeListener("SIGTERM", onEarlySignal);
  return receipt;
}

if (require.main === module) main(process.argv.slice(2)).then(result => {
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exitCode = ["ok", "usage", "version"].includes(result.status) ? 0 : 1;
}).catch(() => { process.stdout.write('{"status":"internal_error","complete":false}\n'); process.exitCode = 1; });

module.exports = { EventParser, resolveLaunch, preflightRequestBudget, probeVersion, VERSION_TIMEOUT_MS,
  SUPERVISOR_MARGIN_SECONDS, isolatedEnv, providerConfigPath, setupMacKeychain, DENIED_TOOLS, RUNTIME_CONFIG, CLI_MODES,
  DEFAULT_TIMEOUT_SECONDS, acquireReleaseLease, checkInstall, parseArgs, resolveMode, openRawStream, readRawStream, main };
