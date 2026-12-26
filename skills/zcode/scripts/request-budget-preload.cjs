"use strict";

// Runs before the pinned Node CLI. Evidence contains only bounded categories
// and counters. Authentication and transport configuration stay with the CLI.
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const https = require("node:https");
const { syncBuiltinESMExports } = require("node:module");
const { fileURLToPath } = require("node:url");
const { digest, currentDispatcher, modelPin } = require("./request-budget.js");

const dir = process.env.ZCODE_WRAPPER_BUDGET_DIR;
const tokenLimit = Number(process.env.ZCODE_WRAPPER_OUTPUT_LIMIT);
if (!dir || digest(process.argv[1]) !== process.env.ZCODE_WRAPPER_ENTRY_SHA256) {
  throw new Error("ZCode request budget runtime mismatch");
}
if (!Number.isSafeInteger(tokenLimit) || tokenLimit < 1 || tokenLimit > 524288) throw new Error("invalid output budget");
function mark(name, value = 1) {
  fs.writeFileSync(path.join(dir, name), value + "\n", { flag: "wx", mode: 0o600 });
}
function markOnce(name, value) {
  try { mark(name, value); } catch (error) { if (error.code !== "EEXIST") throw error; }
}
let denied = false;
function deny(reason, detail) {
  denied = true;
  markOnce("blocked", detail ? reason + "/" + detail : reason);
}
function rejectDispatch(reason = "request_budget_exceeded", detail) {
  deny(reason, detail);
  throw new Error("ZCode request budget prohibits this dispatch");
}
let dispatched = false;
function isReadOrTunnel(method) {
  return ["GET", "HEAD", "OPTIONS", "CONNECT"].includes(String(method ?? "GET").toUpperCase());
}
function reserve(method, wireLimit) {
  if (isReadOrTunnel(method)) return;
  if (denied) throw new Error("ZCode dispatch has already been refused");
  if (dispatched) rejectDispatch();
  if (!Number.isSafeInteger(wireLimit) || wireLimit < 1 || wireLimit > tokenLimit) rejectDispatch("output_limit_unverified");
  dispatched = true;
  try { mark("dispatched", wireLimit); } catch (error) {
    if (error.code !== "EEXIST") throw error;
    rejectDispatch();
  }
}

function unverified(detail) { return rejectDispatch("output_limit_unverified", detail); }

function postUrl(input, method) {
  if (String(method).toUpperCase() !== "POST") unverified("method");
  try { return new URL(input instanceof Request ? input.url : input); }
  catch { unverified("endpoint"); }
}

function outputFields(url) {
  const pathname = url.pathname.replace(/\/$/, "");
  if (pathname.endsWith("/chat/completions")) return ["max_tokens", "max_completion_tokens"];
  if (pathname.endsWith("/messages")) return ["max_tokens"];
  if (pathname.endsWith("/responses")) return ["max_output_tokens"];
  unverified("endpoint");
}

// The pinned BigModel CLI exchanges an existing project's credential for a
// short-lived access token before the model POST. Key creation and other
// account operations have different paths and remain outside this allowance.
const PROJECT_TOKEN_ORIGIN = "https://bigmodel.cn";
const PROJECT_TOKEN_PATH = /^\/api\/biz\/v1\/organization\/[A-Za-z0-9_-]{1,128}\/projects\/[A-Za-z0-9_-]{1,128}\/api_keys\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}\/access_tokens$/;
const PROJECT_TOKEN_BODIES = ["0.0.0-dev", "0.17.1"]
  .map(clientVersion => JSON.stringify({ clientType: "zcode", clientVersion }));
function isProjectTokenUrl(url) {
  return url.origin === PROJECT_TOKEN_ORIGIN && !url.username && !url.password &&
    !url.search && !url.hash && PROJECT_TOKEN_PATH.test(url.pathname);
}

function projectTokenBody(body) {
  if (!(typeof body === "string" || body instanceof Uint8Array) || body.length > 128) {
    unverified("project_token_body");
  }
  const bytes = Buffer.from(body);
  if (!PROJECT_TOKEN_BODIES.includes(bytes.toString("utf8"))) unverified("project_token_body");
  return bytes;
}

function reserveProjectToken(expected, dispatch) {
  if (denied || dispatched) unverified("project_token_order");
  if (dispatch.method !== "POST" || dispatch.origin?.toString() !== PROJECT_TOKEN_ORIGIN ||
      dispatch.path !== expected.pathname) unverified("project_token_destination");
  try { mark("project-token-exchange"); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    unverified("project_token_duplicate");
  }
}

function outputLimit(text, fields) {
  let json;
  try { json = JSON.parse(text); } catch { unverified("json"); }
  if (!json || typeof json !== "object" || Array.isArray(json)) unverified("json");
  verifyWireModel(json);
  const present = fields.filter(field => Object.hasOwn(json, field));
  if (present.length !== 1) unverified(present.length ? "fields_ambiguous" : "field_absent");
  const value = json[present[0]];
  if (!Number.isSafeInteger(value) || value < 1) unverified("field_invalid");
  if (value > tokenLimit) rejectDispatch("output_limit_exceeded", value);
  return value;
}

// Pinned model (optional). The CLI has no flag for a model: it takes the
// default selection from the user's provider file, and when that selection is
// not usable it silently sends the request to another model. So the pin is
// applied where the file is read, in memory only, and checked again on the
// request body. The file holds credentials: it is never copied, and while a
// pin is active neither it nor its lock, temporary or backup siblings can be
// written. Without the variable no fs function is touched.
const pin = process.env.ZCODE_WRAPPER_MODEL_OVERRIDE === undefined ? null : (() => {
  let value = null;
  try { value = modelPin(JSON.parse(process.env.ZCODE_WRAPPER_MODEL_OVERRIDE)); } catch {}
  if (!value || !path.isAbsolute(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? "")) rejectDispatch("model_override_invalid");
  return value;
})();
let pinApplied = false;

function verifyWireModel(json) {
  if (!pin) return;
  if (!pinApplied) rejectDispatch("model_override_not_applied");
  if (json.model !== pin.modelId) rejectDispatch("model_override_mismatch", typeof json.model === "string" ? "different" : "absent");
  // Which body fields carry the reasoning level depends on the provider's
  // rules, so they are recorded for review instead of being judged here.
  const known = (value, names) => value === undefined ? "-" : names.includes(value) ? value : "other";
  markOnce("wire-model", known(json.thinking?.type, ["enabled", "adaptive", "disabled"]) + "/" +
    known(json.output_config?.effort ?? json.reasoning?.effort ?? json.reasoning_effort,
      ["none", "minimal", "low", "medium", "high", "xhigh", "max"]));
}

// The text the CLI would have read with the pinned default selection, or null
// when the file is not one it could use. The keys follow the CLI's own
// encoder: any other order makes it rewrite the file.
function pinnedConfig(text) {
  const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
  let file;
  try { file = JSON.parse(text); } catch { return null; }
  if (!isObject(file) || file.schemaVersion !== 1 || !isObject(file.config)) return null;
  const { schemaVersion, config, ...restOfFile } = file;
  const { providerOrder, providerConfigRules, modelConfigRules, defaultModelSelection, ...restOfConfig } = config;
  return JSON.stringify({ schemaVersion, config: { providerOrder, providerConfigRules, modelConfigRules, ...restOfConfig,
    defaultModelSelection: { providerId: pin.providerId, modelId: pin.modelId, options: { reasoningLevel: pin.reasoningLevel } } },
    ...restOfFile });
}

function pinProviderConfig(given) {
  // Path of an fs argument, or null for descriptors, handles and other types.
  const pathOf = value => {
    try { return path.resolve(value instanceof URL ? fileURLToPath(value) : value instanceof Uint8Array ? Buffer.from(value).toString() : value); }
    catch { return null; }
  };
  const fold = value => process.platform === "linux" ? value : value.toLowerCase();
  // Resolve links in the part of a path that exists.
  const physical = file => {
    for (let head = file, tail = []; ; head = path.dirname(head)) {
      try { return path.join(fs.realpathSync.native(head), ...tail); } catch {}
      if (path.dirname(head) === head) return file;
      tail.unshift(path.basename(head));
    }
  };
  const named = file => fold(path.join(physical(path.dirname(file)), path.basename(file)));
  const targets = [...new Set([named(given), fold(physical(given))])];
  const aliases = value => { const file = pathOf(value); return file === null ? [] : [named(file), fold(physical(file))]; };
  const inside = (parent, file) => file.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
  // The file itself, "<file>.lock/...", "<file>.*.bak" and ".<file>.*.tmp".
  const protects = file => targets.some(target => {
    const directory = path.dirname(target), name = path.basename(target);
    if (!inside(directory, file)) return false;
    const [first] = path.relative(directory, file).split(path.sep);
    return first === name || first.startsWith(name + ".") || first.startsWith("." + name + ".");
  });
  const removesParent = file => targets.some(target => inside(file, target));

  const readFile = fs.promises.readFile;
  fs.promises.readFile = async function readPinnedConfig(file, ...args) {
    const data = await readFile.call(this, file, ...args);
    if (!aliases(file).some(alias => targets.includes(alias))) return data;
    const text = pinnedConfig(typeof data === "string" ? data : data.toString("utf8"));
    if (text === null) return data;
    pinApplied = true;
    markOnce("model-override-applied", pin.modelId);
    return typeof data === "string" ? text : Buffer.from(text);
  };

  const refuse = () => {
    deny("config_write_blocked");
    // Not a code the CLI retries, and not EEXIST, which means "lock is held".
    return Object.assign(new Error("EROFS: the provider configuration is read-only while a model is pinned"), { code: "EROFS" });
  };
  // Positions of the path arguments that a call creates, changes or removes.
  // A copy or a link of the file would put the credentials somewhere else.
  const writes = { writeFile: [0], appendFile: [0], truncate: [0], unlink: [0], rm: [0], rmdir: [0], mkdir: [0], mkdtemp: [0], open: [0],
    rename: [0, 1], copyFile: [0, 1], cp: [0, 1], link: [0, 1], symlink: [1], chmod: [0], lchmod: [0], chown: [0], lchown: [0], utimes: [0], lutimes: [0] };
  const WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND;
  const readsOnly = flags => typeof flags === "number" ? !(flags & WRITE_FLAGS) : flags == null || typeof flags === "function" || ["r", "rs", "sr"].includes(flags);
  const refused = (name, args) => !(name === "open" && readsOnly(args[1])) && writes[name].some(i =>
    aliases(args[i]).some(file => protects(file) || (["rm", "rmdir", "rename"].includes(name) && removesParent(file))));
  for (const name of Object.keys(writes)) {
    for (const [owner, method, fail] of [
      [fs.promises, name, error => Promise.reject(error)],
      [fs, name + "Sync", error => { throw error; }],
      [fs, name, (error, args) => { if (typeof args.at(-1) !== "function") throw error; process.nextTick(args.at(-1), error); }],
    ]) {
      const native = owner[method];
      if (typeof native !== "function") continue;
      owner[method] = function guarded(...args) {
        return refused(name, args) ? fail(refuse(), args) : native.apply(this, args);
      };
    }
  }
}
if (pin) pinProviderConfig(path.resolve(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE));

// The runtime's option-map adapter also calls fetch(new Request(...)) after
// writing its mapped JSON. Snapshot a clone only on that path. The private
// bytes we verify are the bytes we send, even for a mutable underlying stream.
// A finite read deadline and byte/chunk caps bound inspection before I/O.
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
async function snapshotBody(request, signal) {
  if (request.bodyUsed || !request.body || request.body.locked) unverified("body_unavailable");
  if (signal?.aborted) unverified("body_aborted");
  let reader;
  try { reader = request.clone().body.getReader(); } catch { unverified("body_unavailable"); }
  const cancel = () => { reader.cancel().catch(() => {}); };
  let timedOut = false, complete = false;
  const timer = setTimeout(() => { timedOut = true; cancel(); }, 5000);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const chunks = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (timedOut) unverified("body_timeout");
      if (signal?.aborted) unverified("body_aborted");
      if (done) break;
      if (!(value instanceof Uint8Array)) unverified("body_type");
      size += value.byteLength;
      if (size > MAX_SNAPSHOT_BYTES || chunks.length >= 8192) unverified("body_size");
      chunks.push(Buffer.from(value));
    }
    complete = true;
    return Buffer.concat(chunks, size);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
}

// Initialize the bundled undici without performing network I/O. Node 26 uses
// dispatcher protocol 2, whereas Node 22/24 use protocol 1.
new Request("data:,");
const dispatcher = currentDispatcher();
if (typeof dispatcher?.dispatch !== "function") throw new Error("ZCode dispatch boundary unavailable");
const nativeFetch = globalThis.fetch;
globalThis.fetch = async function fetchWithBudget(input, init) {
  const options = { ...init };
  if (currentDispatcher() !== dispatcher || (options.dispatcher && options.dispatcher !== dispatcher)) rejectDispatch("request_transport_unverified");
  const method = options.method ?? (input instanceof Request ? input.method : "GET");
  let wireLimit = null;
  let projectTokenUrl = null;
  if (!isReadOrTunnel(method)) {
    const url = postUrl(input, method);
    if (isProjectTokenUrl(url)) {
      projectTokenUrl = url;
      options.body = projectTokenBody(options.body);
    } else {
      const fields = outputFields(url);
      if (typeof options.body === "string") {
        wireLimit = outputLimit(options.body, fields);
      } else if (options.body == null && input instanceof Request) {
        let bytes;
        try { bytes = await snapshotBody(input, options.signal ?? input.signal); }
        catch (error) { if (denied) throw error; unverified("body_read"); }
        let text;
        try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
        catch { unverified("body_utf8"); }
        wireLimit = outputLimit(text, fields);
        options.body = bytes;
      } else {
        unverified("body_type");
      }
    }
  }
  const guardedDispatcher = { dispatch(options, handler) {
    if (projectTokenUrl) reserveProjectToken(projectTokenUrl, options);
    else reserve(options.method, wireLimit);
    return dispatcher.dispatch(options, handler);
  } };
  return nativeFetch(input, { ...options, dispatcher: guardedDispatcher, redirect: "error" });
};
for (const transport of [http, https]) {
  const request = transport.request;
  transport.request = function requestWithBudget(input, ...args) {
    const options = typeof input === "string" || input instanceof URL ? args[0] : input;
    // The native proxy/CA branch streams the body after http.request creates
    // its socket. Its output cap cannot be proven before a write: fail closed.
    if (!isReadOrTunnel(options?.method) && !dispatched) unverified("http_stream");
    reserve(options?.method, null);
    return request.call(this, input, ...args);
  };
}
syncBuiltinESMExports();
mark("armed");
