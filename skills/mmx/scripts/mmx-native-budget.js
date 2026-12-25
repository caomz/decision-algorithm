"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");

// These npm releases use global fetch for the JSON model POST. Each version
// must match its own reviewed entry bytes before the guard can dispatch.
const auditedEntrypoints = new Map([
  ["1.0.29", "f70cc9e43e141192fcdb69eb80577b15fcfac7a6c5a8341e90ca6d2ad1fc0522"],
  ["1.0.31", "c1eb64b129bdca62bca6a6a03fdd93fbcd8163710ee57946bc4f3960b25673a3"],
]);
function auditedEntryVersion(entry, root, observedDigest = crypto.createHash("sha256").update(fs.readFileSync(entry)).digest("hex")) {
  const metadata = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const expectedDigest = auditedEntrypoints.get(metadata.version);
  return metadata.name === "mmx-cli" && expectedDigest && observedDigest === expectedDigest ? metadata.version : null;
}

function providerCode(value) {
  const code = typeof value === "string" && /^\d{1,10}$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(code) && code > 0 && code <= 2147483647 ? code : null;
}

function retryAfterSeconds(header, now = Date.now()) {
  if (typeof header !== "string") return null;
  if (/^\d+$/.test(header)) {
    const seconds = Number(header);
    return Number.isSafeInteger(seconds) ? seconds : null;
  }
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(header)) return null;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, Math.ceil((date - now) / 1000)) : null;
}

const keyOrigins = Object.freeze({ cn: "https://api.minimaxi.com", global: "https://api.minimax.io" });
const modelPath = "/anthropic/v1/messages";
const keyPattern = /^sk-cp-[A-Za-z0-9_-]{90,160}$/;

function parseKeyPool(value) {
  const rows = JSON.parse(value);
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 3 ||
      !rows.every(row => row && typeof row.key === "string" && keyPattern.test(row.key) && typeof row.region === "string" &&
        Object.hasOwn(keyOrigins, row.region)) ||
      new Set(rows.map(row => row.key)).size !== rows.length) throw new Error("invalid MiniMax key pool");
  return rows.map(({ key, region }, index) => ({ key, region, index: index + 1, origin: keyOrigins[region] }));
}

function keySwitchReason({ http_status: http, provider_error_code: code }) {
  if (![200, 400, 401, 402, 403, 429].includes(http) || [1026, 1027, 1039, 1046].includes(code)) return null;
  if ([1028, 1030, 2056, 2067].includes(code)) return "quota_exhausted";
  if (http === 402 || [1008, 2053].includes(code)) return "balance_exhausted";
  if (http === 401 || http === 403 || [1004, 2049].includes(code)) return "authentication";
  // Code 1002 is ambiguous on its own. Require the rate-limit HTTP status.
  if (code === 2062 || (http === 429 && [null, 1002, 1045].includes(code))) return "rate_limit";
  return null;
}

function saveDiagnostic(file, value) {
  try { fs.writeFileSync(file, JSON.stringify(value), { flag: "wx", mode: 0o600 }); }
  catch { /* A missing diagnostic never changes the native response or request budget. */ }
}

const fetchCauses = {
  MMX_STREAM_INCOMPLETE: ["read_response_body", "incomplete_message_stream"],
  MMX_STREAM_INVALID: ["read_response_body", "invalid_message_stream"],
  MMX_STREAM_ERROR: ["read_response_body", "message_stream_error"],
  MMX_STREAM_LIMIT: ["read_response_body", "message_stream_limit"],
  MMX_STREAM_ABORTED: ["read_response_body", "aborted"],
  UND_ERR_HEADERS_TIMEOUT: ["await_response_headers", "headers_timeout"],
  UND_ERR_BODY_TIMEOUT: ["read_response_body", "body_timeout"],
  UND_ERR_CONNECT_TIMEOUT: ["connect", "connect_timeout"],
  ECONNREFUSED: ["connect", "connection_refused"],
  ENOTFOUND: ["connect", "dns_error"],
  EAI_AGAIN: ["connect", "dns_error"],
  ECONNRESET: [null, "connection_reset"],
  EPIPE: [null, "connection_closed"],
  UND_ERR_SOCKET: [null, "connection_closed"],
  ETIMEDOUT: [null, "network_timeout"],
  ERR_TLS_CERT_ALTNAME_INVALID: ["connect", "tls_certificate_error"],
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: ["connect", "tls_certificate_error"],
  SELF_SIGNED_CERT_IN_CHAIN: ["connect", "tls_certificate_error"],
  DEPTH_ZERO_SELF_SIGNED_CERT: ["connect", "tls_certificate_error"],
  CERT_HAS_EXPIRED: ["connect", "tls_certificate_error"],
};
const transportStages = new Set(["await_response_headers", "read_response_body", "connect"]);
const transportClasses = new Set([...Object.values(fetchCauses).map(([, tag]) => tag),
  "request_deadline", "aborted", "network_unknown"]);

function validTransportDiagnostic(value) {
  return value && typeof value === "object" && Object.keys(value).length === 2 &&
    transportStages.has(value.stage) && transportClasses.has(value.classification);
}

function observeTransportFailure(claim, error, stage) {
  // Never persist exception messages, endpoints, headers or payload contents.
  let current = error;
  for (let depth = 0; depth < 3 && current; depth += 1, current = current.cause) {
    const code = current.code;
    if (typeof code === "string" && Object.hasOwn(fetchCauses, code)) {
      const [knownStage, classification] = fetchCauses[code];
      saveDiagnostic(claim + ".transport", { stage: knownStage ?? stage, classification });
      return;
    }
    if (current.name === "TimeoutError" || current.name === "AbortError") {
      saveDiagnostic(claim + ".transport", { stage,
        classification: current.name === "TimeoutError" ? "request_deadline" : "aborted" });
      return;
    }
  }
  if (stage === "await_response_headers" || error?.code === "MMX_STREAM_READ_FAILED" || error instanceof TypeError) {
    saveDiagnostic(claim + ".transport", { stage, classification: "network_unknown" });
  }
}

function observeResponse(response, claim) {
  try {
    const retryAfter = response?.headers?.get?.("retry-after") ?? null;
    if (Number.isInteger(response?.status) && response.status >= 100 && response.status <= 599) {
      saveDiagnostic(claim + ".http", {
        http_status: response.status,
        retry_after_present: retryAfter !== null,
        retry_after_seconds: retryAfterSeconds(retryAfter),
      });
    }
  } catch { /* Keep the native response even when a diagnostic is unavailable. */ }
  // The audited non-streaming CLI reads this exact response with json(). Read
  // only the code from the value it already parsed. Don't clone or drain a body.
  if (typeof response?.json === "function") {
    const parse = response.json.bind(response);
    try {
      response.json = async (...args) => {
        let body;
        try { body = await parse(...args); }
        catch (error) {
          observeTransportFailure(claim, error, "read_response_body");
          throw error;
        }
        try {
          const code = providerCode(body?.base_resp?.status_code) ?? providerCode(body?.error?.code);
          if (code !== null) saveDiagnostic(claim + ".code", code);
        } catch { /* A diagnostic must not turn parsed JSON into a failure. */ }
        return body;
      };
    } catch { /* A non-writable response still carries the HTTP observation. */ }
  }
  return response;
}

function installFetchBudget(claim, maxTokens, target = globalThis, wait = null, credential = null) {
  if (typeof target.fetch !== "function" || !path.isAbsolute(claim) ||
      !Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new Error("invalid native request budget");
  const send = target.fetch.bind(target);
  target.fetch = async (input, options = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = String(options.method ?? input.method ?? "GET").toUpperCase();
    function rejectBudget() {
      try { fs.writeFileSync(claim + ".blocked", "blocked\n", { flag: "wx", mode: 0o600 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
      throw new Error("MMX native model request exceeded the approved budget");
    }
    const headers = new Headers(options.headers ?? input.headers);
    const isModelPost = method === "POST" && url.pathname.endsWith(modelPath);
    if (credential) {
      const apiKey = headers.get("x-api-key");
      const carriesKey = apiKey === credential.key || headers.get("authorization") === "Bearer " + credential.key;
      const officialModelPost = isModelPost && url.href === credential.origin + modelPath && apiKey === credential.key;
      if ((isModelPost || carriesKey) && !officialModelPost) return rejectBudget();
    }
    // Disallow automatic redirects, including redirects onto the model route.
    if (method === "GET" || method === "HEAD") {
      return send(input, { ...options, redirect: "error" });
    }
    // The audited CLI can refresh OAuth during a chat. Only its distinct
    // form-encoded auth routes may send a POST without spending the model claim.
    const oauthRoute = !credential && ["/oauth2/device/code", "/oauth2/token"].includes(url.pathname);
    if (method === "POST" && oauthRoute &&
        headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/x-www-form-urlencoded") {
      return send(input, { ...options, redirect: "error" });
    }
    if (!isModelPost) return rejectBudget();
    let body;
    try { body = JSON.parse(options.body); } catch { return rejectBudget(); }
    if (!Number.isSafeInteger(body?.max_tokens) || body.max_tokens < 1 || body.max_tokens > maxTokens) {
      return rejectBudget();
    }
    // Resolve the current dispatcher at send time. The audited CLI installs
    // its ProxyAgent after the preload, with the caller's original proxy/TLS.
    const dispatchOptions = {};
    if (wait) {
      const dispatcher = wait.currentDispatcher();
      if (typeof dispatcher?.dispatch !== "function") throw new Error("MMX request dispatcher unavailable");
      dispatchOptions.dispatcher = {
        dispatch(opts, handler) {
          return dispatcher.dispatch({ ...opts, headersTimeout: wait.ms, bodyTimeout: wait.ms, idempotent: false }, handler);
        },
      };
    }
    try {
      // One atomic reservation per wrapper invocation, shared with inherited
      // workers. A failed send permanently consumes the reservation.
      fs.writeFileSync(claim, String(body.max_tokens) + "\n", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code === "EEXIST") return rejectBudget();
      throw error;
    }
    // The CLI consumes a JSON message. Request SSE on the wire so long turns
    // can send response headers and progress before their final answer.
    const stream = wait?.streamMessages === true && (body.stream === false || body.stream === undefined);
    const request = { ...options, ...dispatchOptions, redirect: "error" };
    if (stream) {
      request.body = JSON.stringify({ ...body, stream: true });
      headers.delete("content-length");
      request.headers = headers;
    }
    const started = performance.now();
    let response;
    try {
      response = await (wait?.send ?? send)(input, request);
    } catch (error) {
      observeTransportFailure(claim, error, "await_response_headers");
      throw error;
    }
    observeResponse(response, claim);
    if (!stream) return response;
    const contentType = response.headers?.get?.("content-type")?.split(";")[0].trim().toLowerCase();
    const format = contentType === "text/event-stream" ? "sse" : contentType === "application/json" ? "json" : "other";
    saveDiagnostic(claim + ".response", { format, headers_ms: Math.round(performance.now() - started) });
    if (!response.ok || format !== "sse") return response;
    try {
      const { readMessageStream } = require("./mmx-message-stream.js");
      const message = await readMessageStream(response);
      return new Response(JSON.stringify(message), { status: response.status, headers: { "content-type": "application/json" } });
    } catch (error) {
      // A stream error is never a terminal quota rejection, even with a
      // numeric code. Keep it separate from the .code used for rotation.
      const { isStreamDetail, isStreamPhase } = require("./mmx-message-stream.js");
      if (isStreamDetail(error?.streamDetail)) saveDiagnostic(claim + ".stream-error", {
        detail: error.streamDetail, phase: isStreamPhase(error.streamPhase) ? error.streamPhase : null,
        provider_error_code: providerCode(error.streamProviderCode),
      });
      observeTransportFailure(claim, error, "read_response_body");
      throw error;
    }
  };
}

module.exports = { auditedEntryVersion, installFetchBudget, providerCode, retryAfterSeconds, validTransportDiagnostic,
  parseKeyPool, keySwitchReason };
