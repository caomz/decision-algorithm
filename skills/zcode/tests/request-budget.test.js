"use strict";
require("./support/env.js");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const budget = require("../scripts/request-budget.js");
const { EventParser, preflightRequestBudget } = require("../scripts/zcode-chat.js");
const preload = require.resolve("../scripts/request-budget-preload.cjs");

test("a second native model request event fails immediately, including same-model events", () => {
  const p = new EventParser();
  const event = (iteration) => JSON.stringify({ type: "session.updated", payload: {
    messageCount: 1, iteration, modelId: "fake-model", providerId: "fake-provider", toolCount: 0,
  } });
  p.accept(event(0));
  assert.throws(() => p.accept(event(1)), { status: "request_budget_exceeded" });
  assert.equal(p.requests, 2);
});

test("preflight rejects an unreviewed launcher before it can run", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "z-budget-unknown-"));
  const file = path.join(dir, process.platform === "win32" ? "zcode.exe" : "zcode");
  const marker = path.join(dir, "executed");
  fs.writeFileSync(file, "#!/usr/bin/env node\nrequire('fs').writeFileSync(" + JSON.stringify(marker) + ",'1')\n", { mode: 0o700 });
  assert.equal(preflightRequestBudget({ PATH: dir }).ok, false);
  assert.equal(fs.existsSync(marker), false);
});

// The listener counts arrivals independent of the guard. The child only
// receives the synthetic endpoint and writes no headers, bodies or credentials to evidence.
const cases = {
  success: [1, null], throttle: [1, "request_budget_exceeded"], disconnect: [1, "request_budget_exceeded"],
  concurrent: [1, "request_budget_exceeded"], mixed: [1, "request_budget_exceeded"], redirect: [1, null],
  "over-limit": [0, "output_limit_exceeded"], "missing-limit": [0, "output_limit_unverified", "field_absent"],
  "ambiguous-limit": [0, "output_limit_unverified", "fields_ambiguous"], "unknown-path": [0, "output_limit_unverified", "endpoint"],
  "proxy-write": [0, "output_limit_unverified", "http_stream"],
};
for (const [scenario, [expectedArrivals, blockedReason, blockedDetail]] of Object.entries(cases)) {
  test("wire request and token limits: " + scenario, { timeout: 15000 }, async t => {
    let arrivals = 0;
    const server = http.createServer((req, res) => {
      arrivals++;
      if (scenario === "disconnect") {
        res.writeHead(200, { "Content-Length": "30" });
        res.write("partial");
        setImmediate(() => res.destroy());
      } else if (scenario === "throttle") { res.writeHead(429); res.end(); }
      else if (scenario === "redirect") { res.writeHead(307, { Location: "/second" }); res.end(); }
      else res.end("ok");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "z-budget-wire-"));
    const file = path.join(dir, "client.cjs");
    const source = `
const http = require("node:http"), url = process.argv[2], scenario = process.argv[3];
const body = scenario === "over-limit" ? {"max_tokens": 9} : scenario==="missing-limit" ? {} :
  scenario==="ambiguous-limit" ? {"max_tokens": 8, "max_completion_tokens": 99} : {"max_tokens": 8};
const post = async () => (await fetch(url, { method: "POST", body: JSON.stringify(body) })).text();
const legacy = () => new Promise((ok, bad) => {
  const req = http.request(new URL(url), { method:"POST" }, res => { res.resume(); res.on("end", ok); res.on("error", bad); });
  req.on("error", bad); req.end();
});
(async () => {
  if (scenario === "concurrent") await Promise.allSettled([post(),post()]);
  else if (scenario === "mixed") { await post(); await legacy().catch(()=>{}); }
  else if (scenario === "proxy-write") await legacy().catch(()=>{});
  else { await post().catch(()=>{}); if (["throttle","disconnect"].includes(scenario)) await post().catch(()=>{}); }
})().catch(()=>{ process.exitCode=1; });`;
    fs.writeFileSync(file, source);
    const child = spawn(process.execPath, ["--require", preload, file,
      "http://127.0.0.1:" + server.address().port + (scenario==="unknown-path" ? "/unknown" : "/v1/chat/completions"), scenario],
    { stdio: ["ignore", "ignore", "pipe"], env: { HOME: dir, TMPDIR: dir, ZCODE_WRAPPER_BUDGET_DIR: dir, ZCODE_WRAPPER_ENTRY_SHA256: budget.digest(file), ZCODE_WRAPPER_OUTPUT_LIMIT: "8" } });
    let err = "";
    child.stderr.on("data", bytes => { err += bytes; });
    const [code] = await once(child, "close");
    assert.equal(code, 0, err);
    assert.equal(arrivals, expectedArrivals);
    assert.deepEqual(budget.observation(dir, {level:"local_test",entry_sha256:budget.digest(file),max_output_tokens:8}, 1),
      { limit:1, attempts:expectedArrivals, project_token_exchanges:0, blocked:Boolean(blockedReason), blocked_reason:blockedReason,
        ...(blockedDetail ? { blocked_detail: blockedDetail } : {}),
        ...(scenario === "over-limit" ? { blocked_output_tokens: 9 } : {}),
        verified:true, level:"local_test", entry_sha256:budget.digest(file), model_request_events:1, max_output_tokens:8,
        wire_max_output_tokens:expectedArrivals ? 8 : null, output_limit_verified:Boolean(expectedArrivals) });
  });
}

for (const [scenario, expected, detail] of [
  ["signed-in", ["exchange", "model"]],
  ["runtime-version", ["exchange", "model"]],
  ["already-used", ["exchange"], "project_token_duplicate"],
  ["too-late", ["model"], "project_token_order"],
  ["ineligible-payload", [], "project_token_body"],
  ["different-origin", [], "endpoint"],
  ["key-creation", [], "endpoint"],
  ["redirect", ["exchange"]],
  ["model-over-cap", ["exchange"]],
]) {
  test("existing project token exchange: " + scenario, { timeout: 12000 }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "z-budget-project-token-"));
    const transport = path.join(dir, "fixture-transport.cjs");
    const file = path.join(dir, "client.cjs");
    // Both supported Node dispatcher slots point to an in-memory transport.
    // The fixture uses the real Fetch pipeline, with zero sockets or credentials.
    fs.writeFileSync(transport, `
const fs = require("node:fs"), path = require("node:path");
const origin = "https://bigmodel.cn";
const scenario = process.argv[2];
const fake = { dispatch(options, handler) {
  const isExchange = options.path.endsWith("/access_tokens");
  if (isExchange && options.origin.toString() !== origin) throw new Error("unexpected synthetic origin");
  fs.appendFileSync(path.join(__dirname, "dispatches"), isExchange ? "exchange\\n" : "model\\n");
  const redirect = scenario === "redirect" && isExchange;
  const code = redirect ? 307 : 200;
  const headers = redirect ? [Buffer.from("location"), Buffer.from("/other")] : [];
  if (handler.onConnect) {
    handler.onConnect(() => {});
    handler.onHeaders(code, headers, () => {}, redirect ? "Temporary Redirect" : "OK");
    handler.onComplete([]);
  } else {
    const controller = { abort() {}, pause() {}, resume() {}, paused: false, aborted: false };
    handler.onRequestStart(controller, null);
    handler.onResponseStart(controller, code, redirect ? { location: "/other" } : {}, redirect ? "Temporary Redirect" : "OK");
    handler.onResponseEnd(controller, {});
  }
  return true;
}};
new Request("data:,");
for (const key of ["undici.globalDispatcher.1", "undici.globalDispatcher.2"]) globalThis[Symbol.for(key)] = fake;`);
    fs.writeFileSync(file, `
const origin = process.argv[2] === "different-origin" ? "https://fixture.invalid" : "https://bigmodel.cn";
const path = "/api/biz/v1/organization/sample_org/projects/sample_project/api_keys";
const project = origin + path + (process.argv[2] === "key-creation" ? "" : "/sample_key.test_id/access_tokens");
const scenario = process.argv[2];
const body = { clientType: "zcode", clientVersion: scenario === "runtime-version" ? "0.17.1" : "0.0.0-dev" };
if (scenario === "ineligible-payload") body.other = false;
const token = () => fetch(project, { method: "POST", body: Buffer.from(JSON.stringify(body)) });
const model = () => fetch("https://fixture.invalid/v1/messages", { method: "POST",
  body: JSON.stringify({ max_tokens: scenario === "model-over-cap" ? 9 : 8 }) });
(async () => {
  if (scenario === "too-late") { await model(); await token().catch(() => {}); return; }
  await token().catch(() => {});
  if (scenario === "already-used") await token().catch(() => {});
  if (["signed-in","runtime-version","model-over-cap"].includes(scenario)) await model().catch(() => {});
})().catch(error => { console.error(error); process.exitCode = 1; });`);
    const hash = budget.digest(file);
    const child = spawn(process.execPath, ["--require", transport, "--require", preload, file, scenario], {
      stdio: ["ignore", "ignore", "pipe"], env: { HOME: dir, TMPDIR: dir, ZCODE_WRAPPER_BUDGET_DIR: dir,
        ZCODE_WRAPPER_ENTRY_SHA256: hash, ZCODE_WRAPPER_OUTPUT_LIMIT: "8" },
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    const [code] = await once(child, "close");
    assert.equal(code, 0, stderr);
    const log = path.join(dir, "dispatches");
    const sent = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
    assert.deepEqual(sent, expected);
    const proof = budget.observation(dir, { level: "fixture", entry_sha256: hash, max_output_tokens: 8 }, 1);
    assert.equal(proof.project_token_exchanges, Number(expected.includes("exchange")));
    assert.equal(proof.attempts, Number(expected.includes("model")));
    assert.equal(proof.blocked_detail, detail);
    assert.equal(proof.blocked_reason, scenario === "model-over-cap" ? "output_limit_exceeded" : detail ? "output_limit_unverified" : null);
    assert.equal(proof.blocked_output_tokens, scenario === "model-over-cap" ? 9 : undefined);
  });
}

for (const [scenario, expectedArrivals, reason, detail] of [
  ["request", 1, null], ["null-init-body", 1, null], ["override", 1, null],
  ["duplicate", 1, "request_budget_exceeded"], ["excessive-limit", 0, "output_limit_exceeded"],
  ["invalid-utf8", 0, "output_limit_unverified", "body_utf8"],
  ["consumed", 0, "output_limit_unverified", "body_unavailable"],
  ["large", 0, "output_limit_unverified", "body_size"],
  ["abort", 0, "output_limit_unverified", "body_aborted"],
  ["stalled", 0, "output_limit_unverified", "body_timeout"],
]) {
  test("Request-body wire proof: " + scenario, { timeout: 15000 }, async t => {
    const original = ' { "note": "中文🌟", "max_completion_tokens" : 8 }\n';
    const received = [];
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      received.push(Buffer.concat(chunks));
      res.end("ok");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "z-request-body-"));
    const file = path.join(dir, "client.cjs");
    fs.writeFileSync(file, `
const assert=require("node:assert/strict"), original=${JSON.stringify(original)}, [url, scenario]=process.argv.slice(2);
(async () => {
  const controller = new AbortController();
  let body = original;
  if (scenario === "excessive-limit" || scenario === "override") body = '{"max_completion_tokens":9}';
  if (scenario === "invalid-utf8") body = new Uint8Array([0xff,0x00]);
  if (scenario === "large") body = "x".repeat(4 * 1024 * 1024 + 1);
  if (scenario === "stalled" || scenario === "abort") body = new ReadableStream({start(){}});
  const req = new Request(url,{method:"POST",body,duplex:"half",signal:controller.signal});
  if (scenario === "consumed") await req.text();
  if (scenario === "abort") setTimeout(()=>controller.abort(),20);
  const init = scenario === "override" ? {body: original} : scenario === "null-init-body" ? {body:null} : undefined;
  try {
    assert.equal(await (await fetch(req, init)).text(), "ok");
    assert.ok(["request","null-init-body","override","duplicate"].includes(scenario));
  } catch (error) {
    if (["request","null-init-body","override","duplicate"].includes(scenario)) throw error;
  }
  if (scenario === "duplicate") await assert.rejects(fetch(req));
  assert.equal(req.bodyUsed, scenario === "consumed");
  if (scenario === "request") assert.equal(await req.text(),original);
  else if (!req.bodyUsed) req.body.cancel().catch(()=>{});
})().catch(error=>{console.error(error);process.exitCode=1});`);
    const entryHash = budget.digest(file);
    const child = spawn(process.execPath, ["--require",preload,file,
      "http://127.0.0.1:" + server.address().port + "/v1/chat/completions", scenario],
      {stdio:["ignore","ignore","pipe"],env:{HOME:dir,TMPDIR:dir,ZCODE_WRAPPER_BUDGET_DIR:dir,ZCODE_WRAPPER_ENTRY_SHA256:entryHash,ZCODE_WRAPPER_OUTPUT_LIMIT:"8"}});
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    let stderr="";
    child.stderr.on("data",chunk=>{stderr+=chunk;});
    const [code] = await once(child, "close");
    assert.equal(code,0,stderr);
    assert.deepEqual(received, Array.from({length:expectedArrivals},()=>Buffer.from(original)));
    const proof = budget.observation(dir,{level:"test",entry_sha256:entryHash,max_output_tokens:8},1);
    assert.equal(proof.blocked_reason,reason);
    assert.equal(proof.blocked_detail,detail);
    assert.equal(proof.attempts,expectedArrivals);
    assert.equal(proof.wire_max_output_tokens,expectedArrivals ? 8 : null);
    assert.equal(proof.blocked_output_tokens, scenario === "excessive-limit" ? 9 : undefined);
  });
}

// Pinned model. The child stands in for the CLI: it reads the provider file
// through fs/promises like zcode-runtime 0.17.1 does, then sends one request.
const PIN = { providerId: "bigmodel-api", modelId: "GLM-5.4", reasoningLevel: "max" };
const SECRET = "synthetic-provider-secret";
function providerFile(selection = { providerId: "bigmodel-api", modelId: "GLM-5.3-Flash", options: { reasoningLevel: "low" } }) {
  return { schemaVersion: 1, config: {
    providerOrder: ["bigmodel-api"],
    providerConfigRules: { providerRules: [{ providerId: "bigmodel-api", enabled: true,
      config: { access: { type: "api-key", apiKey: SECRET }, personalModelIds: ["GLM-5.3-Flash", "GLM-5.4"] } }] },
    modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    ...(selection ? { defaultModelSelection: selection } : {}),
  } };
}
const pinnedPrelude = `
const fs = require("node:fs"), path = require("node:path"), { pathToFileURL } = require("node:url");
const file = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, dir = path.dirname(file), url = process.argv[2];
const post = (body, target = url) => fetch(target, { method: "POST", body: JSON.stringify(body) }).then(r => r.text());
const read = async options => { const data = await fs.promises.readFile(file, options); return JSON.parse(data); };
const report = value => fs.writeFileSync(path.join(__dirname, "report.json"), JSON.stringify(value));
const main = async () => {`;
async function pinned(t, body, { pin = JSON.stringify(PIN), config = providerFile(), env = {} } = {}) {
  const bodies = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => { bodies.push(JSON.parse(Buffer.concat(chunks))); res.end("ok"); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "z-budget-pin-"));
  const evidence = path.join(root, "evidence"), store = path.join(root, "store"), client = path.join(root, "client.cjs");
  for (const dir of [evidence, store]) fs.mkdirSync(dir);
  const file = path.join(store, "provider_config.json");
  fs.writeFileSync(file, typeof config === "string" ? config : JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.writeFileSync(client, pinnedPrelude + body + "\n};\nmain().catch(error => { process.stderr.write(String(error.message)); process.exitCode = 1; });");
  const state = () => { const s = fs.statSync(file, { bigint: true });
    return { bytes: fs.readFileSync(file, "utf8"), mtime: s.mtimeNs, ctime: s.ctimeNs, ino: s.ino, mode: s.mode, links: s.nlink, siblings: fs.readdirSync(store) }; };
  const before = state();
  const child = spawn(process.execPath, ["--require", preload, client, "http://127.0.0.1:" + server.address().port + "/v1/messages"], {
    cwd: root, stdio: ["ignore", "ignore", "pipe"],
    env: { HOME: root, TMPDIR: root, ZCODE_WRAPPER_BUDGET_DIR: evidence, ZCODE_WRAPPER_ENTRY_SHA256: budget.digest(client),
      ZCODE_WRAPPER_OUTPUT_LIMIT: "8", ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: file,
      ...(pin === undefined || pin === null ? {} : { ZCODE_WRAPPER_MODEL_OVERRIDE: pin }), ...env },
  });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const [code] = await once(child, "close");
  assert.ok(!stderr.includes(SECRET));
  for (const name of fs.readdirSync(evidence)) assert.ok(!fs.readFileSync(path.join(evidence, name), "utf8").includes(SECRET));
  const reportFile = path.join(root, "report.json");
  return { code, stderr, bodies, file, before, after: fs.existsSync(file) ? state() : null, armed: fs.existsSync(path.join(evidence, "armed")),
    report: fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, "utf8")) : null,
    seen: budget.observation(evidence, { level: "local_test", entry_sha256: "x", max_output_tokens: 8, ...(pin == null ? {} : { model_override: true }) }, 1) };
}

test("a pinned model replaces the host default in memory for every read and reaches the wire", { timeout: 15000 }, async t => {
  const run = await pinned(t, `
  const first = await read("utf8"), polled = [await read("utf8"), await read({ encoding: "utf8" })];
  const raw = await fs.promises.readFile(file);
  report({ first, same: polled.every(value => JSON.stringify(value) === JSON.stringify(first)), buffer: Buffer.isBuffer(raw), raw: JSON.parse(raw) });
  await post({ model: first.config.defaultModelSelection.modelId, max_tokens: 8, thinking: { type: "enabled" }, output_config: { effort: "max" } });`);
  assert.equal(run.code, 0, run.stderr);
  const expected = providerFile({ providerId: "bigmodel-api", modelId: "GLM-5.4", options: { reasoningLevel: "max" } });
  // Byte-for-byte the canonical encoding, so the CLI finds nothing to rewrite.
  assert.equal(JSON.stringify(run.report.first), JSON.stringify(expected));
  assert.deepEqual([run.report.same, run.report.buffer, JSON.stringify(run.report.raw)], [true, true, JSON.stringify(expected)]);
  assert.equal(run.bodies[0].model, "GLM-5.4");
  assert.deepEqual(run.after, run.before);
  assert.equal(run.seen.blocked, false);
  assert.deepEqual(run.seen.model_override, { applied: true, wire_model_verified: true, wire_thinking: "enabled", wire_effort: "max" });
});

test("a pinned model puts the selection in canonical position whatever the host file had", { timeout: 15000 }, async t => {
  const canonical = providerFile();
  const { defaultModelSelection, ...config } = canonical.config;
  for (const [label, host] of Object.entries({
    absent: { schemaVersion: 1, config },
    first: { schemaVersion: 1, config: { defaultModelSelection, ...config } },
    "envelope reversed": { config: canonical.config, schemaVersion: 1 },
  })) {
    const run = await pinned(t, "report(await read('utf8')); await post({ model: 'GLM-5.4', max_tokens: 8 });", { config: host });
    assert.equal(run.code, 0, label + run.stderr);
    assert.equal(JSON.stringify(run.report), JSON.stringify(providerFile({ providerId: "bigmodel-api", modelId: "GLM-5.4", options: { reasoningLevel: "max" } })), label);
    assert.deepEqual(run.after, run.before, label);
  }
});

for (const [label, body, config, reason, detail] of [
  ["a silent fallback to another model", "await read('utf8'); await post({ model: 'GLM-5.3-Flash', max_tokens: 8 });", undefined, "model_override_mismatch", "different"],
  ["a body without a model", "await read('utf8'); await post({ max_tokens: 8 });", undefined, "model_override_mismatch", "absent"],
  ["a null model", "await read('utf8'); await post({ model: null, max_tokens: 8 });", undefined, "model_override_mismatch", "absent"],
  ["a file that was never read", "await post({ model: 'GLM-5.4', max_tokens: 8 });", undefined, "model_override_not_applied"],
  ["a read path the pin does not cover", "JSON.parse(fs.readFileSync(file, 'utf8')); await post({ model: 'GLM-5.4', max_tokens: 8 });", undefined, "model_override_not_applied"],
  ["another schema version", "await read('utf8'); await post({ model: 'GLM-5.4', max_tokens: 8 });", { ...providerFile(), schemaVersion: 2 }, "model_override_not_applied"],
  ["a file that is not JSON", "await read('utf8').catch(() => {}); await post({ model: 'GLM-5.4', max_tokens: 8 });", "{", "model_override_not_applied"],
]) {
  test("a pinned request is refused before dispatch for " + label, { timeout: 15000 }, async t => {
    const run = await pinned(t, body, { config });
    assert.equal(run.code, 1);
    assert.equal(run.bodies.length, 0);
    assert.equal(run.seen.attempts, 0);
    assert.equal(run.seen.blocked_reason, reason);
    assert.equal(run.seen.blocked_detail, detail);
    assert.equal(run.seen.model_override.wire_model_verified, false);
    assert.deepEqual(run.after, run.before);
  });
}

const attempts = {
  promises: ["writeFile(file, 'x')", "writeFile(tmp, 'x')", "writeFile(file + '.corrupt-1.bak', 'x')", "appendFile(file, 'x')", "truncate(file)",
    "open(file, 'r+')", "open(file, 'w')", "open(file, fs.constants.O_WRONLY)", "rename(other, file)", "rename(file, other)", "rm(file)", "unlink(file)",
    "mkdir(file + '.lock')", "writeFile(path.join(file + '.lock', 'owner-1.json'), 'x')", "copyFile(other, file)", "copyFile(file, other)",
    "link(file, other + '2')", "symlink(other, tmp)", "chmod(file, 0o644)", "utimes(file, 1, 1)", "cp(other, file, { force: true })",
    "rm(dir, { recursive: true })", "rename(dir, dir + '-moved')", "writeFile(alias, 'x')", "writeFile(path.relative(process.cwd(), file), 'x')",
    "writeFile(pathToFileURL(file), 'x')", "writeFile(Buffer.from(file), 'x')", "mkdir(path.join(path.dirname(alias), 'provider_config.json.lock'))"],
  Sync: ["writeFileSync(file, 'x')", "openSync(file, 'a')", "renameSync(other, file)", "unlinkSync(file)", "mkdirSync(file + '.lock')", "rmSync(dir, { recursive: true })"],
  callback: ["writeFile(file, 'x', done)", "rename(other, file, done)", "mkdir(file + '.lock', done)", "open(file, 'w', done)"],
};
test("with a pinned model every write to the provider file, its lock, temporary or backup files is refused", {
  skip: process.platform === "win32" && "requires POSIX links", timeout: 15000,
}, async t => {
  const run = await pinned(t, `
  const other = path.join(__dirname, "other"), tmp = path.join(dir, ".provider_config.json.1.2.abc.tmp"), link = path.join(__dirname, "linked");
  fs.writeFileSync(other, "{}"); fs.symlinkSync(dir, link);
  const alias = path.join(link, process.platform === "darwin" ? "PROVIDER_CONFIG.json" : "provider_config.json");
  await read("utf8");
  const codes = {};
  const attempt = async (label, run) => { try { await run(); codes[label] = "ALLOWED"; } catch (error) { codes[label] = error.code; } };
  ${attempts.promises.map(call => `await attempt(${JSON.stringify(call)}, () => fs.promises.${call});`).join("\n  ")}
  ${attempts.Sync.map(call => `await attempt(${JSON.stringify(call)}, () => fs.${call});`).join("\n  ")}
  ${attempts.callback.map(call => `await attempt(${JSON.stringify("callback " + call)}, () => new Promise((ok, bad) => { const done = error => error ? bad(error) : ok(); fs.${call}; }));`).join("\n  ")}
  await attempt("stream", () => new Promise((ok, bad) => fs.createWriteStream(file).on("open", ok).on("error", bad)));
  report(codes);
  await post({ model: "GLM-5.4", max_tokens: 8 });`);
  assert.deepEqual(new Set(Object.values(run.report)), new Set(["EROFS"]), JSON.stringify(run.report));
  assert.equal(Object.keys(run.report).length, Object.values(attempts).flat().length + 1);
  assert.deepEqual(run.after, run.before);
  assert.equal(run.seen.blocked_reason, "config_write_blocked");
  assert.equal(run.bodies.length, 0, "a refused write must also refuse the request");
  assert.equal(run.code, 1);
});

test("a pinned model leaves unrelated files and reads alone", { timeout: 15000 }, async t => {
  const run = await pinned(t, `
  const state = path.join(dir, "telemetry-state.json");
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(state + ".tmp", "{}"); await fs.promises.rename(state + ".tmp", state);
  fs.appendFileSync(state, " "); fs.unlinkSync(state);
  const handle = await fs.promises.open(file, "r"); await handle.close();
  report({ own: fs.readFileSync(__filename, "utf8") === await fs.promises.readFile(__filename, "utf8") });
  const { config } = await read("utf8");
  await post({ model: config.defaultModelSelection.modelId, max_tokens: 8 });`);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.report, { own: true });
  assert.equal(run.seen.blocked, false);
  assert.deepEqual(run.seen.model_override, { applied: true, wire_model_verified: true, wire_thinking: null, wire_effort: null });
  assert.deepEqual(run.after.bytes, run.before.bytes);
});

for (const pin of ["", "{", "null", "[]", "{}", JSON.stringify({ ...PIN, extra: "x" }), JSON.stringify({ ...PIN, modelId: 5 }),
  JSON.stringify({ ...PIN, modelId: " GLM-5.4" }), JSON.stringify({ providerId: PIN.providerId, modelId: PIN.modelId })]) {
  test("a malformed pin stops the runtime before it starts: " + (pin || "empty"), { timeout: 15000 }, async t => {
    const run = await pinned(t, "await post({ model: 'GLM-5.4', max_tokens: 8 });", { pin });
    assert.notEqual(run.code, 0);
    assert.equal(run.armed, false);
    assert.equal(run.bodies.length, 0);
    assert.equal(run.seen.blocked_reason, "model_override_invalid");
  });
}

test("without a pin nothing is replaced, protected or reported", { timeout: 15000 }, async t => {
  const run = await pinned(t, `
  const { config } = await read("utf8");
  await fs.promises.mkdir(file + ".lock"); await fs.promises.rmdir(file + ".lock");
  await fs.promises.writeFile(file, "{}");
  await post({ model: config.defaultModelSelection.modelId, max_tokens: 8 });`, { pin: null });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.bodies[0].model, "GLM-5.3-Flash");
  assert.equal(run.after.bytes, "{}");
  assert.equal(Object.hasOwn(run.seen, "model_override"), false);
});

test("the pin follows the provider file through links, by either name", {
  skip: process.platform === "win32" && "requires POSIX links", timeout: 15000,
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "z-budget-link-")), store = path.join(root, "real"), alias = path.join(root, "alias");
  fs.mkdirSync(store);
  fs.symlinkSync(store, alias);
  const real = path.join(store, "provider_config.json"), linked = path.join(alias, "linked.json");
  fs.writeFileSync(real, JSON.stringify(providerFile()));
  fs.symlinkSync("provider_config.json", path.join(store, "linked.json"));
  const run = await pinned(t, `
  const names = ${JSON.stringify([linked, path.join(alias, "provider_config.json"), real])};
  const models = [], codes = [];
  for (const name of names) models.push(JSON.parse(await fs.promises.readFile(name, "utf8")).config.defaultModelSelection.modelId);
  for (const name of [...names, ...names.map(name => name + ".lock")]) codes.push(await fs.promises.writeFile(name, "x").then(() => "ALLOWED", error => error.code));
  report({ models, codes });`, { env: { ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: linked } });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.report.models, ["GLM-5.4", "GLM-5.4", "GLM-5.4"]);
  assert.deepEqual(new Set(run.report.codes), new Set(["EROFS"]));
  assert.deepEqual(fs.readdirSync(store).sort(), ["linked.json", "provider_config.json"]);
});
