"use strict";
require("./support/env.js");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { installFetchBudget } = require("../scripts/mmx-native-budget.js");

const route = "/anthropic/v1/messages";
const payload = {
  model: "MiniMax-M4", max_tokens: 128, stream: false, temperature: 0,
  messages: [{ role: "user", content: "Return a brief receipt." }],
};

async function endpoint(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push({ path: req.url, body });
      respond(body, res);
    } catch (error) {
      res.destroy(error);
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { url: `http://127.0.0.1:${server.address().port}${route}`, requests };
}

// Inject the loopback transport via the same wait.send / currentDispatcher seam
// as the preload. Both modes use the same transport, wait budget and server.
function client(t, url, streamMessages) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mmx-stream-transport-"));
  const claim = path.join(dir, "claim");
  const controller = new AbortController();
  const target = { fetch() { throw new Error("Selected transport was bypassed"); } };
  const selected = {
    dispatch(opts, send) {
      assert.equal(opts.idempotent, false);
      assert.equal(opts.headersTimeout, 2000);
      assert.equal(opts.bodyTimeout, 2000);
      return send();
    },
  };
  const wait = {
    ms: 2000, currentDispatcher: () => selected,
    send(input, options) {
      assert.equal(input, url);
      assert.equal(options.signal, controller.signal);
      assert.equal(options.redirect, "error");
      const { dispatcher, ...wire } = options;
      return dispatcher.dispatch({}, () => fetch(input, wire));
    },
  };
  if (streamMessages !== undefined) wait.streamMessages = streamMessages;
  installFetchBudget(claim, 128, target, wait);
  t.after(() => {
    for (const suffix of ["", ".http", ".code", ".blocked", ".transport", ".response", ".stream-error"]) {
      const file = claim + suffix;
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    fs.rmdirSync(dir);
  });
  return {
    claim,
    post(body = payload) {
      return target.fetch(url, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(body), signal: controller.signal,
      });
    },
  };
}

function event(type, fields = {}) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
}

const start = event("message_start", { message: {
  id: "msg_loopback", type: "message", role: "assistant", model: "MiniMax-M4-fixture-revision",
  content: [], stop_reason: null, stop_sequence: null,
  usage: { input_tokens: 17, output_tokens: 0 },
} });
const answer = event("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
  + event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "local receipt" } })
  + event("content_block_stop", { index: 0 })
  + event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 9 } });

test("early SSE events keep the same idle connection alive until the final receipt", async t => {
  const idleMs = 500;
  const { url, requests } = await endpoint(t, (body, res) => {
    res.socket.setTimeout(idleMs, () => res.destroy());
    if (!body.stream) {
      // Emulate a nonstreaming server that can send nothing until inference ends.
      const finish = setTimeout(() => res.end("{}"), 2 * idleMs);
      res.once("close", () => clearTimeout(finish));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(start);
    const until = Date.now() + 2 * idleMs;
    const heartbeat = setInterval(() => {
      if (Date.now() < until) res.write(event("ping"));
      else {
        clearInterval(heartbeat);
        res.end(answer + event("message_stop"));
      }
    }, idleMs / 10);
    res.once("close", () => clearInterval(heartbeat));
  });

  const original = client(t, url);
  await assert.rejects(original.post());
  const streaming = client(t, url, true);
  const response = await streaming.post();
  const message = await response.json();
  assert.equal(message.id, "msg_loopback");
  assert.equal(message.model, "MiniMax-M4-fixture-revision");
  assert.equal(message.stop_reason, "end_turn");
  assert.equal(message.usage.input_tokens, 17);
  assert.equal(message.usage.output_tokens, 9);
  assert.deepEqual(message.content, [{ type: "text", text: "local receipt" }]);
  assert.deepEqual(requests, [
    { path: route, body: payload }, { path: route, body: { ...payload, stream: true } },
  ]);
  assert.equal(fs.readFileSync(streaming.claim, "utf8"), "128\n");
  const evidence = JSON.parse(fs.readFileSync(streaming.claim + ".response", "utf8"));
  assert.equal(evidence.format, "sse");
  assert.ok(Number.isSafeInteger(evidence.headers_ms) && evidence.headers_ms >= 0);
});

test("an incomplete event stream does not produce a success or restore the request budget", async t => {
  const { url, requests } = await endpoint(t, (_body, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(start + answer); // stop_reason is present but message_stop was never received.
  });
  const { post } = client(t, url, true);
  await assert.rejects(async () => (await post()).json());
  await assert.rejects(post(), /approved budget/);
  assert.deepEqual(requests, [{ path: route, body: { ...payload, stream: true } }]);
});

test("a socket closed mid-stream is recorded as a body transport failure", async t => {
  const { url, requests } = await endpoint(t, (_body, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(start);
    setTimeout(() => res.destroy(), 100);
  });
  const { post, claim } = client(t, url, true);
  await assert.rejects(post());
  const diagnostic = JSON.parse(fs.readFileSync(claim + ".transport", "utf8"));
  assert.equal(diagnostic.stage, "read_response_body");
  assert.ok(["connection_closed", "connection_reset"].includes(diagnostic.classification));
  assert.equal(requests.length, 1);
});

test("a rate-limited POST preserves the provider error body and cannot dispatch twice", async t => {
  const denial = { type: "error", error: { type: "rate_limit_error", message: "fixture busy" } };
  const { url, requests } = await endpoint(t, (_body, res) => {
    res.writeHead(429, { "content-type": "application/json", "retry-after": "7" });
    res.end(JSON.stringify(denial));
  });
  const { post, claim } = client(t, url, true);
  const response = await post();
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), denial);
  const httpReceipt = JSON.parse(fs.readFileSync(claim + ".http", "utf8"));
  assert.equal(httpReceipt.retry_after_seconds, 7);
  await assert.rejects(post(), /approved budget/);
  assert.deepEqual(requests, [{ path: route, body: { ...payload, stream: true } }]);
});

test("a provider returning JSON to a streamed request retains its native message", async t => {
  const native = { id: "json_reply", type: "message", role: "assistant", model: "MiniMax-M4",
    content: [{ type: "text", text: "JSON response" }], stop_reason: "end_turn",
    stop_sequence: null, usage: { input_tokens: 12, output_tokens: 6 } };
  const { url, requests } = await endpoint(t, (_body, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(native));
  });
  const { post } = client(t, url, true);
  assert.deepEqual(await (await post()).json(), native);
  assert.deepEqual(requests, [{ path: route, body: { ...payload, stream: true } }]);
});

test("an over-budget model request never reaches the local server in streaming mode", async t => {
  const { url, requests } = await endpoint(t, (_body, res) => res.end("{}"));
  const { post } = client(t, url, true);
  await assert.rejects(post({ ...payload, max_tokens: 129 }), /approved budget/);
  assert.equal(requests.length, 0);
});
