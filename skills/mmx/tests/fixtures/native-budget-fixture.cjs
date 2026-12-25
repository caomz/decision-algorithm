"use strict";

// The fake package only uses an in-memory fetch implementation. A test process
// can trust this exact entry without adding a test exception to the shipped CLI.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const cp = require("node:child_process");
const Module = require("node:module");

const entryText = `#!/usr/bin/env node
import { createRequire } from "node:module";
const req = createRequire(import.meta.url);
if (!globalThis.__mmxNoNetworkTransport) throw new Error("offline transport missing");
const opts = JSON.parse(req("node:fs").readFileSync(new URL("../driver.json",import.meta.url)));
if (opts.response) process.env.FAKE_NATIVE_HTTP = JSON.stringify(opts.response);
if (process.env.FAKE_GUARD_WORKER) {
  const worker = new (req("node:worker_threads").Worker)("0", {eval:true});
  if (await new Promise(resolve=>worker.once("exit",resolve))) throw new Error("worker preload failed");
}
const n = Number(process.env.FAKE_WIRE_TOKENS ?? process.argv[process.argv.indexOf("--max-tokens") + 1]);
const flag = key => process.argv.includes(key) ? process.argv[process.argv.indexOf(key) + 1] : null;
const base = flag("--base-url") || "https://mmx-fixture.invalid";
const key = flag("--api-key");
const payload = {max_tokens:n};
if (opts.poolResponses) {
  if (process.env.MMX_CHAT_KEY_RECORD !== undefined || !/^sk-cp-[ABC]+$/.test(key || "")) throw new Error("fixture expected a synthetic in-memory Key");
  const index = "ABC".indexOf(key[6]);
  const params = opts.poolResponses[index];
  process.env.FAKE_POOL_TRACE = opts.args[1] + "/mmx-pool-posts.jsonl";
  process.env.FAKE_NATIVE_HTTP = JSON.stringify(params || {});
  const messages = req("node:fs").readFileSync(flag("--messages-file"), "utf8");
  payload.messages = JSON.parse(messages);
}
const response = await fetch(base + "/anthropic/v1/messages", {
  method:"POST", body:JSON.stringify(payload), ...(key ? {headers:{"x-api-key":key}} : {}),
});
if (process.env.FAKE_NATIVE_HTTP) {
  try {
    const body = await response.json();
    if (opts.poolResponses && (!response.ok || body.base_resp?.status_code)) {
      const auth = response.status === 401 || response.status === 403;
      const timeout = response.status === 504;
      const moderation = body.base_resp?.status_code === 1027;
      process.exitCode = auth ? 3 : timeout ? 5 : moderation ? 10 : 4;
      process.stderr.write(JSON.stringify({error:{code:process.exitCode,message:"fixture rejection"}}));
      process.exit(process.exitCode);
    }
  }
  catch (error) {
    if (!process.env.FAKE_BODY_DEADLINE) throw error;
    process.stderr.write(JSON.stringify({ error: { code: 1, message: "API returned non-JSON response" } }));
    process.exit(1);
  }
}
const driver = req(opts.file);
if (opts.method) await driver[opts.method](...(opts.args || []));
`;
const fixtureDigest = crypto.createHash("sha256").update(entryText).digest("hex");
const undiciText = `if (process.env.FAKE_GUARD_FAILURE === "import") throw Error("synthetic import failure");
if (process.env.FAKE_GUARD_FAILURE === "hang") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);
let current;
class Agent {
  constructor(options) { this.options = options; }
  dispatch(options) {
    globalThis.__fakeWait = { headersTimeout: options.headersTimeout, bodyTimeout: options.bodyTimeout };
    return true;
  }
}
const offlineFetch = async (_url, options) => {
  options?.dispatcher?.dispatch({}, {});
  if (!process.env.FAKE_NATIVE_HTTP) return new Response("offline", {status:200});
  const params = JSON.parse(process.env.FAKE_NATIVE_HTTP || "{}");
  if (process.env.FAKE_POOL_TRACE) {
    const { createHash } = require("node:crypto");
    const key = new Headers(options.headers).get("x-api-key");
    require("node:fs").appendFileSync(process.env.FAKE_POOL_TRACE, JSON.stringify({
      key: "ABC".indexOf(key[6]) + 1,
      body: createHash("sha256").update(options.body).digest("hex"),
      redirect: options.redirect,
      status: params.status || 200,
      at: Date.now(),
    }) + "\\n");
  }
  const response = new Response(params.sse ?? JSON.stringify(params.body || {}), {status:params.status || 200,headers:params.headers});
  if (params.disconnect) response.json = async () => {
    throw new TypeError("synthetic-private", {cause: {code: "UND_ERR_SOCKET"}});
  };
  if (process.env.FAKE_BODY_DEADLINE) {
    response.json = async () => { throw new DOMException("synthetic timeout", "TimeoutError"); };
  }
  return response;
};
module.exports={Agent,fetch:offlineFetch,getGlobalDispatcher:()=>current,setGlobalDispatcher(a){
  if (process.env.FAKE_GUARD_FAILURE === "dispatcher") throw Error("synthetic dispatcher failure");
  globalThis.__fakeGuard=a.options;
  globalThis.__mmxNoNetworkTransport=true;
  globalThis.fetch=offlineFetch;
  current=a;
}};`;

function install(bin, file, method = null, args = [], response = null, poolResponses = null) {
  const pkgRoot = path.join(bin, "node_modules/mmx-cli");
  const entry = path.join(pkgRoot, "dist/mmx.mjs");
  const undici = path.join(pkgRoot, "node_modules/undici");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.mkdirSync(undici, { recursive: true });
  fs.writeFileSync(entry, entryText, { mode: 0o700, flag: "wx" });
  fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({
    name: "mmx-cli", version: "1.0.29", bin: { mmx: "dist/mmx.mjs" },
  }));
  fs.writeFileSync(path.join(pkgRoot, "driver.json"), JSON.stringify({ file, method, args, response, poolResponses }));
  fs.writeFileSync(path.join(undici, "package.json"), '{"name":"undici","main":"index.js"}');
  fs.writeFileSync(path.join(undici, "index.js"), undiciText);
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(bin, "mmx.cmd"), '@echo off\r\n"%_prog%" "%dp0%\\node_modules\\mmx-cli\\dist\\mmx.mjs" %*\r\n');
  } else fs.symlinkSync(entry, path.join(bin, "mmx"));
  return { pkgRoot, pkgBin: bin, entry };
}

// Run only in test processes that explicitly preload this test dependency.
// Verify both the fixture entry and its no-network transport before substituting
// its identity. Real payload checks, native request counting and receipts stand.
if (module.parent?.id === "internal/preload") {
  const load = Module._load;
  Module._load = function (name, parent, isMain) {
    const exported = load.call(this, name, parent, isMain);
    if (name !== "./mmx-native-budget.js") return exported;
    return { ...exported, auditedEntryVersion(entry, root) {
      const digest = crypto.createHash("sha256").update(fs.readFileSync(entry)).digest("hex");
      if (digest !== fixtureDigest) return null;
      if (fs.readFileSync(path.join(root, "node_modules/undici/index.js"), "utf8") !== undiciText) return null;
      return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
    } };
  };
  const spawn = cp.spawn;
  cp.spawn = function (command, args, options) {
    if (command === process.execPath && Array.isArray(args) &&
        (["mmx-chat.js", "review-run.js"].includes(path.basename(args[0] || "")) ||
         (args[0] === "--require" && path.basename(args[1] || "") === "fetch-timeout-guard.js"))) {
      return spawn(command, ["--require", __filename, ...args], options);
    }
    return spawn(command, args, options);
  };
}

module.exports = { install, undiciText };
