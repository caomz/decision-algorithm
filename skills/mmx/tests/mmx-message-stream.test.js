"use strict";
require("./support/env.js");

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readMessageStream, isStreamDetail } = require("../scripts/mmx-message-stream");

const headers = { "content-type": "text/event-stream; charset=utf-8" };
const secret = "upstream-private-annotation";
const begin = {
  type: "message_start", message: { id: "msg_test", model: "MiniMax-M4", type: "message", role: "assistant",
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 42, output_tokens: 1, cache_read_input_tokens: 3 } },
};
const ping = { type: "ping" };
const start = (index, content_block) => ({ type: "content_block_start", index, content_block });
const delta = (index, change) => ({ type: "content_block_delta", index, delta: change });
const stop = index => ({ type: "content_block_stop", index });
const finish = (stop_reason = "end_turn", stop_sequence = null) => ({
  type: "message_delta", delta: { stop_reason, stop_sequence }, usage: { output_tokens: 13 },
});
const end = { type: "message_stop" };
const text = value => ({ type: "text", text: value });
const textDelta = value => ({ type: "text_delta", text: value });
const ordinary = [begin, start(0, text("")), delta(0, textDelta("结果")), stop(0), finish(), end];
const encode = packet => `event: ${packet.type}\ndata: ${JSON.stringify(packet)}\n\n`;
const streamOf = packets => new Response(packets.map(encode).join(""), { headers });

async function rejects(response, code = "MMX_STREAM_INVALID", detail) {
  await assert.rejects(readMessageStream(response), error => error.code === code &&
    isStreamDetail(error.streamDetail) && (!detail || error.streamDetail === detail) &&
    error.message === "MiniMax message stream could not be verified." && error.cause === undefined);
}

test("keeps native message metadata, cumulative counts and text blocks, discarding private thinking data", async () => {
  const packets = [ping, begin,
    start(0, { type: "thinking", thinking: secret }), delta(0, { type: "thinking_delta", thinking: secret }),
    ping, delta(0, { type: "signature_delta", signature: secret }), stop(0),
    start(1, { type: "redacted_thinking", data: secret }), stop(1),
    start(2, text("中")), delta(2, textDelta("文")), stop(2), start(3, text("")), delta(3, textDelta("🙂")), stop(3),
    finish("stop_sequence", "\nEND"), end];
  const encoded = Buffer.from("\uFEFF:keep-alive\n\n" + packets.map(encode).join("") + "data: [DONE]\n\n");
  const wire = Buffer.from(encoded.toString().replaceAll("\n", "\r\n"));
  let offset = 0;
  const response = new Response(new ReadableStream({
    pull(controller) {
      if (offset < wire.length) controller.enqueue(wire.subarray(offset, ++offset));
      else controller.close();
    },
  }), { headers });
  assert.deepEqual(await readMessageStream(response), {
    id: "msg_test", type: "message", role: "assistant", model: "MiniMax-M4",
    content: [{ type: "thinking" }, { type: "redacted_thinking" }, text("中文"), text("🙂")],
    stop_reason: "stop_sequence", stop_sequence: "\nEND", usage: { input_tokens: 42, output_tokens: 13, cache_read_input_tokens: 3 },
  });
});

test("accepts bare CR, multiline data, unnamed SSE messages, and max_tokens without inventing an answer", async () => {
  const lines = [begin, start(0, { type: "thinking", thinking: "" }), stop(0), finish("max_tokens"), end]
    .map(packet => JSON.stringify(packet, null, 1).split("\n").map(x => "data: " + x).join("\r") + "\r\r");
  const result = await readMessageStream(new Response(lines.join(""), { headers }));
  assert.equal(result.stop_reason, "max_tokens");
  assert.deepEqual(result.content, [{ type: "thinking" }]);
});

test("requires native identity, assistant message shape, and both usage observations", async () => {
  for (const patch of [{ id: "" }, { model: null }, { role: "user" }, { type: "other" }, { content: [text("fake")] },
    { usage: null }, { usage: { input_tokens: -1 } }, { usage: { input_tokens: 2.5 } }]) {
    await rejects(streamOf([{ ...begin, message: { ...begin.message, ...patch } }, ...ordinary.slice(1)]));
  }
  for (const patch of [{ usage: {} }, { usage: { output_tokens: 0 } }, { delta: {} }, { delta: { stop_reason: "unknown" } },
    { delta: { stop_reason: "end_turn", stop_sequence: "unmatched" } }]) {
    await rejects(streamOf([begin, { ...finish(), ...patch }, end]));
  }
});

test("settles the provider's initial zero prompt usage, retaining final native counters", async () => {
  const initial = { ...begin, message: { ...begin.message, usage: { input_tokens: 0, output_tokens: 0 } } };
  const terminal = { ...finish(), delta: { stop_reason: "end_turn" },
    usage: { input_tokens: 1, output_tokens: 54, cache_read_input_tokens: 218 } };
  const result = await readMessageStream(streamOf([initial, ping, ...ordinary.slice(1, -2), terminal, end]));
  assert.deepEqual(result.usage, terminal.usage);
  for (const [key, detail] of [["input_tokens", "input_count_decreased"], ["output_tokens", "output_count_decreased"],
    ["cache_read_input_tokens", "cache_count_decreased"], ["cache_creation_input_tokens", "cache_count_decreased"]]) {
    const partial = { ...begin, message: { ...begin.message, usage: { input_tokens: 0, [key]: 5 } } };
    const decreasing = { ...terminal, usage: { ...terminal.usage, [key]: 4 } };
    await rejects(streamOf([partial, decreasing, end]), "MMX_STREAM_INVALID", detail);
  }
});

test("records fixed structural details instead of upstream identifiers, event labels or token values", async () => {
  assert.equal(isStreamDetail(secret), false);
  assert.equal(isStreamDetail("constructor"), false);
  await rejects(new Response("data: " + secret + "\n\n", { headers }), "MMX_STREAM_INVALID", "event_json");
  await rejects(new Response("event: " + secret + "\ndata: " + JSON.stringify(begin) + "\n\n", { headers }),
    "MMX_STREAM_INVALID", "event_name_mismatch");
  const invalid = { ...begin, message: { ...begin.message, model: secret + "!" } };
  await rejects(streamOf([invalid]), "MMX_STREAM_INVALID", "start_model");
  await rejects(streamOf([begin, start(3, text(secret))]), "MMX_STREAM_INVALID", "block_start_index");
  await rejects(streamOf([begin, { ...finish(), usage: { output_tokens: secret } }]), "MMX_STREAM_INVALID", "final_output_count");
});

test("rejects misordered, cross-block and duplicate events", async () => {
  const t0 = start(0, text(""));
  for (const events of [
    [begin, begin, finish(), end], [t0, finish(), end], [begin, delta(0, textDelta("a"))],
    [begin, t0, delta(1, textDelta("a"))], [begin, start(1, text("a"))], [begin, t0, stop(1)],
    [begin, t0, start(1, text(""))], [begin, t0, stop(0), stop(0)], [begin, t0, finish(), end],
    [begin, t0, delta(0, { type: "thinking_delta", thinking: secret })],
    [begin, start(0, { type: "thinking" }), delta(0, textDelta(secret))],
    [begin, start(0, { type: "tool_use" })], [begin, finish(), finish(), end], [begin, end],
    [...ordinary, end], [...ordinary, begin],
  ]) await rejects(streamOf(events));
  const valid = ordinary.map(encode).join("");
  await rejects(new Response(valid + "data: [DONE]\n\ndata: [DONE]\n\n", { headers }));
  await rejects(new Response("data: [DONE]\n\n", { headers }));
  await rejects(new Response(valid.replace("event: message_delta", "event: message_stop"), { headers }));
});

test("fails closed on incomplete termination, malformed JSON, invalid UTF-8 and wrong MIME", async () => {
  await rejects(streamOf(ordinary.slice(0, -1)), "MMX_STREAM_INCOMPLETE");
  await rejects(new Response(ordinary.map(encode).join("").trimEnd(), { headers }), "MMX_STREAM_INCOMPLETE");
  await rejects(new Response("data: " + secret + "\n\n", { headers }));
  await rejects(new Response(Buffer.from([100, 97, 116, 97, 58, 0xc3, 0, 10, 10]), { headers }));
  await rejects(new Response("{}", { headers: { "content-type": "application/json" } }));
});

test("cancels a live body on error events without surfacing upstream data", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(encode({ type: "error", error: { message: secret } }))); },
    cancel() { cancelled = true; },
  });
  await rejects(new Response(body, { headers }), "MMX_STREAM_ERROR");
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
});

test("failure progress excludes payloads, including a body timeout after content", async () => {
  for (const [events, phase, code] of [
    [[ping, { type: "error", error: { code: "2056", message: secret } }], "before_message", 2056],
    [[begin, { type: "error", error: { code: secret } }], "message", null],
    [[begin, start(0, text(secret)), { type: "error", error: { code: 2147483648 } }], "content", null],
    [[begin, { type: "ping", base_resp: { status_code: 1030 } }], "message", 1030],
    [ordinary.slice(0, 2), "content", null],
    [ordinary.slice(0, -1), "terminal_delta", null],
  ]) {
    const body = new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from(events.map(encode).join(""))); },
      pull(controller) { controller.error(new DOMException(secret, "TimeoutError")); },
    });
    await assert.rejects(readMessageStream(new Response(body, { headers })), error => {
      assert.equal(error.streamPhase, phase);
      assert.equal(error.streamProviderCode ?? null, code);
      assert.doesNotMatch(JSON.stringify(error), /upstream-private/);
      return true;
    });
  }
});

test("reader rejections preserve only known transport codes/names on a new safe error", async () => {
  const leaked = { name: secret, message: secret, stack: secret, request: secret, cause: { detail: secret } };
  for (const [source, cause] of [
    [new TypeError(secret, { cause: { ...leaked, code: "UND_ERR_SOCKET" } }), { code: "UND_ERR_SOCKET" }],
    [{ ...leaked, code: "UND_ERR_BODY_TIMEOUT" }, { code: "UND_ERR_BODY_TIMEOUT" }],
    [{ ...leaked, code: "ETIMEDOUT" }, { code: "ETIMEDOUT" }],
    [new DOMException(secret, "TimeoutError"), { name: "TimeoutError" }],
    [new TypeError(secret, { cause: new DOMException(secret, "AbortError") }), { name: "AbortError" }],
    [{ ...leaked, code: secret }, undefined],
    [new Error(secret, { cause: { code: "MMX_STREAM_INVALID", streamDetail: "event_json" } }), undefined],
  ]) {
    const body = new ReadableStream({ pull(c) { c.error(source); } });
    await assert.rejects(readMessageStream(new Response(body, { headers })), error => {
      const aborted = cause?.name === "AbortError";
      assert.equal(error.code, aborted ? "MMX_STREAM_ABORTED" : "MMX_STREAM_READ_FAILED");
      assert.equal(error.streamDetail, aborted ? "body_aborted" : "body_read");
      assert.equal(error.message, "MiniMax message stream could not be verified.");
      assert.deepEqual(error.cause, cause);
      assert.notEqual(error.cause, source);
      assert.equal(error.stack.includes(secret) || JSON.stringify(error).includes(secret), false);
      return true;
    });
    assert.equal(body.locked, false);
  }
});

test("bounds individual SSE frames, aggregate text and content block count", async () => {
  await rejects(new Response("data: " + "x".repeat(2 * 1024 * 1024) + "\n\n", { headers }), "MMX_STREAM_LIMIT");
  const part = delta(0, textDelta("x".repeat(1024 * 1024)));
  await rejects(streamOf([begin, start(0, text("x")), ...Array(8).fill(part), stop(0), finish(), end]), "MMX_STREAM_LIMIT");
  const many = [begin];
  for (let i = 0; i <= 4096; i++) many.push(start(i, text("")), stop(i));
  await rejects(streamOf(many), "MMX_STREAM_LIMIT");
});
