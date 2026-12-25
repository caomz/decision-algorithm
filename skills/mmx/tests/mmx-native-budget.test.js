"use strict";
require("./support/env.js");

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { auditedEntryVersion, installFetchBudget } = require("../scripts/mmx-native-budget.js");

const url = "https://native-fixture.invalid/anthropic/v1/messages";
const payload = tokens => ({ method: "POST", body: JSON.stringify({ max_tokens: tokens }) });

test("native entry allowlist requires the audited version and matching digest", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mmx-native-identity-"));
  const metadata = path.join(dir, "package.json");
  t.after(() => {
    fs.unlinkSync(metadata);
    fs.rmdirSync(dir);
  });
  const oldDigest = "f70cc9e43e141192fcdb69eb80577b15fcfac7a6c5a8341e90ca6d2ad1fc0522";
  const newDigest = "c1eb64b129bdca62bca6a6a03fdd93fbcd8163710ee57946bc4f3960b25673a3";
  for (const [name, version, digest, expected] of [
    ["mmx-cli", "1.0.29", oldDigest, "1.0.29"],
    ["mmx-cli", "1.0.31", newDigest, "1.0.31"],
    ["mmx-cli", "1.0.29", newDigest, null],
    ["mmx-cli", "1.0.31", oldDigest, null],
    ["mmx-cli", "1.0.30", newDigest, null],
    ["another-cli", "1.0.31", newDigest, null],
  ]) {
    fs.writeFileSync(metadata, JSON.stringify({ name, version }));
    assert.equal(auditedEntryVersion(null, dir, digest), expected);
  }
});
function fixture(t, respond = async () => "ok", wait) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mmx-native-budget-"));
  const claim = path.join(dir, "claim");
  const calls = [];
  t.after(() => {
    for (const name of [claim, claim + ".blocked", claim + ".http", claim + ".transport"]) {
      if (fs.existsSync(name)) fs.unlinkSync(name);
    }
    fs.rmdirSync(dir);
  });
  function client(credential = null) {
    const target = { fetch: async (...params) => { calls.push(params); return respond(...params); } };
    installFetchBudget(claim, 24, target, wait, credential);
    return target;
  }
  return { claim, calls, client };
}

test("two concurrent native clients share one irreversible allocation", async t => {
  const { calls, claim, client } = fixture(t);
  const a = client(), b = client();
  const sent = await Promise.allSettled([a.fetch(url, payload(20)), b.fetch(url, payload(20))]);
  assert.deepEqual(sent.map(x => x.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].redirect, "error");
  assert.equal(fs.readFileSync(claim, "utf8"), "20\n");
  assert.equal(fs.readFileSync(claim + ".blocked", "utf8"), "blocked\n");
});

test("a Keychain credential can only reach its exact official model endpoint", async t => {
  const { calls, client } = fixture(t);
  const key = "sk-cp-" + "A".repeat(119);
  const origin = "https://api.minimaxi.com";
  const target = client({ key, origin });
  const options = { ...payload(24), headers: { "x-api-key": key } };
  await assert.rejects(target.fetch(url, options), /approved budget/);
  await assert.rejects(target.fetch(origin + "/v1/token_plan/remains", { headers: options.headers }), /approved budget/);
  await assert.rejects(target.fetch(origin + "/anthropic/v1/messages?key=bad", options), /approved budget/);
  await assert.rejects(target.fetch(origin + "/anthropic/v1/messages", payload(24)), /approved budget/);
  assert.equal(calls.length, 0);
  assert.equal(await target.fetch(origin + "/anthropic/v1/messages", options), "ok");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].redirect, "error");
});

test("request loss consumes the reservation; a new client cannot replay", async t => {
  const { calls, client } = fixture(t, async () => { throw Error("lost response"); });
  await assert.rejects(client().fetch(url, payload(24)), /lost response/);
  await assert.rejects(client().fetch(url, payload(24)), /approved budget/);
  assert.equal(calls.length, 1);
});

test("rejects malformed or oversized payloads and unexpected write routes before dispatch", async t => {
  const { calls, client, claim } = fixture(t);
  const a = client();
  for (const [target, options] of [[url, payload(25)], [url, { method: "POST", body: "?" }],
    [url, payload(null)], ["https://native-fixture.invalid/?wrong=/anthropic/v1/messages", payload(10)],
    ["https://native-fixture.invalid/oauth2/token", payload(10)], [url, { method: "PUT" }]]) {
    await assert.rejects(a.fetch(target, options), /approved budget/);
  }
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(claim), false);
});

test("metadata and form-encoded OAuth may precede the single model fetch without redirects", async t => {
  const { calls, client } = fixture(t);
  const a = client();
  await a.fetch("https://native-fixture.invalid/region");
  await a.fetch("https://native-fixture.invalid/oauth2/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "synthetic" }),
  });
  await a.fetch(url, payload(24));
  await assert.rejects(a.fetch(url, payload(24)));
  assert.equal(calls.length, 3);
  assert.ok(calls.every(([, options]) => options.redirect === "error"));
});

test("the model fetch uses the CLI-selected transport and original signal with a 500-second wait", async t => {
  let activeDispatcher = null;
  const dispatched = [];
  const signal = AbortSignal.timeout(500000);
  const { calls, client } = fixture(t, async () => "local native fetch", {
    ms: 500000,
    currentDispatcher: () => activeDispatcher,
    send: async (_input, options) => {
      assert.equal(options.signal, signal);
      assert.equal(options.redirect, "error");
      assert.equal(options.dispatcher.dispatch({ headersTimeout: 300000 }, {}), true);
      return "package response";
    },
  });
  const a = client();
  activeDispatcher = {
    dispatch(options) {
      assert.equal(this, activeDispatcher);
      dispatched.push(options);
      return true;
    },
  };
  assert.equal(await a.fetch("https://native-fixture.invalid/metadata"), "local native fetch");
  assert.equal(await a.fetch(url, { ...payload(20), signal }), "package response");
  assert.deepEqual(dispatched, [{ headersTimeout: 500000, bodyTimeout: 500000, idempotent: false }]);
  assert.equal(calls.length, 1, "only the audited model route overrides the native fetch transport");
});

test("native network diagnostics retain only an allowlisted phase and cause", async t => {
  const upstream = new TypeError("private host name and bearer token", {
    cause: Object.assign(new Error("private upstream context"), { code: "UND_ERR_HEADERS_TIMEOUT" }),
  });
  const { claim, client } = fixture(t, async () => { throw upstream; });
  await assert.rejects(client().fetch(url, payload(12)), error => error === upstream);
  assert.deepEqual(JSON.parse(fs.readFileSync(claim + ".transport", "utf8")), {
    stage: "await_response_headers", classification: "headers_timeout",
  });
});

test("a body read TypeError without a socket code still blocks 429 replay", async t => {
  const { claim, client } = fixture(t, async () => ({
    status: 429, headers: new Headers(), json: async () => { throw new TypeError("terminated"); },
  }));
  const response = await client().fetch(url, payload(12));
  await assert.rejects(response.json(), TypeError);
  assert.deepEqual(JSON.parse(fs.readFileSync(claim + ".transport", "utf8")), {
    stage: "read_response_body", classification: "network_unknown",
  });
});

test("body timeouts keep the response-header observation", async t => {
  const upstream = new TypeError("private body text", {
    cause: Object.assign(new Error("private response context"), { code: "UND_ERR_BODY_TIMEOUT" }),
  });
  const { claim, client } = fixture(t, async () => ({
    status: 200, headers: new Headers(), json: async () => { throw upstream; },
  }));
  const response = await client().fetch(url, payload(12));
  await assert.rejects(response.json(), error => error === upstream);
  assert.deepEqual(JSON.parse(fs.readFileSync(claim + ".transport", "utf8")), {
    stage: "read_response_body", classification: "body_timeout",
  });
  assert.equal(JSON.parse(fs.readFileSync(claim + ".http", "utf8")).http_status, 200);
});
