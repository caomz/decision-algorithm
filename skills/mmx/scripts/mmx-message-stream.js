"use strict";

// Adapt the Messages SSE protocol to the non-streaming response consumed by
// the pinned CLI. The caller owns the request, credentials and retry policy.
const MAX_WIRE = 128 * 1024 * 1024;
const MAX_FRAME = 2 * 1024 * 1024;
const MAX_TEXT = 8 * 1024 * 1024;
const MAX_BLOCKS = 4096;
const reasons = new Set(["end_turn", "stop_sequence", "max_tokens"]);
const counters = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"];
// These tokens may enter a receipt. Do not derive them from upstream field values.
const streamDetails = new Set([
  "http_status", "response_mime", "response_reader", "body_read", "body_aborted", "chunk_type", "wire_limit",
  "frame_limit", "frame_encoding", "duplicate_event_field", "unfinished_frame", "event_json",
  "event_shape", "generic_event_name", "event_name_mismatch", "upstream_error_event", "upstream_error_status",
  "done_marker_order", "event_after_stop", "duplicate_start", "start_message", "start_type", "start_role",
  "start_id", "start_model", "start_content_missing", "start_content_nonempty", "start_terminal_fields",
  "start_usage_missing", "start_input_count", "final_usage_missing", "final_output_count", "usage_count",
  "output_count_decreased", "input_count_decreased", "cache_count_decreased",
  "missing_message_start", "expected_message_stop", "block_start_overlap", "block_start_shape", "block_start_index",
  "block_count_limit", "block_type", "text_value", "text_limit", "delta_without_block", "delta_index",
  "delta_shape", "delta_for_text", "delta_for_thinking", "delta_for_redacted", "stop_without_block", "stop_index",
  "terminal_with_open_block", "terminal_delta_shape", "terminal_reason", "terminal_sequence", "unsupported_event",
  "missing_message_stop",
]);
function isStreamDetail(value) { return streamDetails.has(value); }
const phases = new Set(["before_message", "message", "content", "terminal_delta", "stopped"]);
function isStreamPhase(value) { return phases.has(value); }

class StreamFailure extends Error {
  constructor(code, detail) {
    super("MiniMax message stream could not be verified.");
    this.code = code;
    this.streamDetail = detail;
  }
}
function fail(detail, code = "MMX_STREAM_INVALID") { throw new StreamFailure(code, detail); }
const bodyReadCodes = new Set(["UND_ERR_SOCKET", "EPIPE", "ECONNRESET", "UND_ERR_BODY_TIMEOUT", "ETIMEDOUT"]);

function bodyReadFailure(error) {
  // Some versions wrap the socket error in TypeError("terminated"). Retain
  // only the first recognised code/name, never the native error or its fields.
  let cause;
  try {
    let current = error;
    for (let depth = 0; depth < 3 && current; depth++) {
      const code = current.code;
      const name = current.name;
      if (bodyReadCodes.has(code)) { cause = { code }; break; }
      if (name === "AbortError" || name === "TimeoutError") { cause = { name }; break; }
      current = current.cause;
    }
  } catch { /* An unreadable cause supplies no diagnostic. */ }
  const aborted = cause?.name === "AbortError";
  const failure = new StreamFailure(aborted ? "MMX_STREAM_ABORTED" : "MMX_STREAM_READ_FAILED",
    aborted ? "body_aborted" : "body_read");
  if (cause) failure.cause = cause;
  return failure;
}

function isRecord(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function count(value) { return Number.isSafeInteger(value) && value >= 0; }
function identifier(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(value) && !/^sk-/i.test(value);
}

function messageAccumulator() {
  let message, block, textBytes = 0, stopped = false, doneMarker = false;
  let phase = "before_message";

  function addText(text) {
    if (typeof text !== "string") fail("text_value");
    textBytes += Buffer.byteLength(text);
    if (textBytes > MAX_TEXT) fail("text_limit", "MMX_STREAM_LIMIT");
    block.text += text;
  }

  function readUsage(usage, initial) {
    if (!isRecord(usage)) fail(initial ? "start_usage_missing" : "final_usage_missing");
    if (!count(usage[initial ? "input_tokens" : "output_tokens"])) fail(initial ? "start_input_count" : "final_output_count");
    for (const key of counters) {
      if (!Object.hasOwn(usage, key)) continue;
      if (!count(usage[key])) fail("usage_count");
      const previous = message.usage[key];
      // MiniMax can send provisional (including zero) counters at start and
      // settle prompt, cache and completion usage in the terminal delta.
      if (previous !== undefined && usage[key] < previous) {
        if (key === "output_tokens") fail("output_count_decreased");
        if (key === "input_tokens") fail("input_count_decreased");
        fail("cache_count_decreased");
      }
      message.usage[key] = usage[key];
    }
  }

  function consume(event, data) {
    if (data === "[DONE]") {
      if (!stopped || doneMarker || (event !== null && event !== "message")) fail("done_marker_order");
      doneMarker = true;
      return;
    }
    let packet;
    try { packet = JSON.parse(data); } catch { fail("event_json"); }
    if (!isRecord(packet)) fail("event_shape");
    if (event !== null && event !== packet.type) fail(event === "message" ? "generic_event_name" : "event_name_mismatch");
    if (packet.type === "error" || (packet.base_resp && packet.base_resp.status_code !== 0)) {
      const failure = new StreamFailure("MMX_STREAM_ERROR",
        packet.type === "error" ? "upstream_error_event" : "upstream_error_status");
      const raw = packet.base_resp?.status_code || packet.error?.code;
      const code = typeof raw === "string" && /^\d{1,10}$/.test(raw) ? Number(raw) : raw;
      if (Number.isSafeInteger(code) && code > 0 && code <= 2147483647) failure.streamProviderCode = code;
      throw failure;
    }
    if (packet.type === "ping" && !doneMarker) return;
    if (stopped) fail("event_after_stop");
    if (packet.type === "message_start") {
      const m = packet.message;
      if (message) fail("duplicate_start");
      if (!isRecord(m)) fail("start_message");
      if (m.type !== "message") fail("start_type");
      if (m.role !== "assistant") fail("start_role");
      if (!identifier(m.id)) fail("start_id");
      if (!identifier(m.model)) fail("start_model");
      if (!Array.isArray(m.content)) fail("start_content_missing");
      if (m.content.length) fail("start_content_nonempty");
      if (m.stop_reason != null || m.stop_sequence != null) fail("start_terminal_fields");
      message = { id: m.id, type: m.type, role: m.role, model: m.model, content: [], usage: {} };
      readUsage(m.usage, true);
      phase = "message";
      return;
    }
    if (!message) fail("missing_message_start");
    if (message.stop_reason) {
      if (packet.type !== "message_stop") fail("expected_message_stop");
      stopped = true;
      phase = "stopped";
      return;
    }
    switch (packet.type) {
      case "content_block_start": {
        const value = packet.content_block;
        if (block) fail("block_start_overlap");
        if (!isRecord(value)) fail("block_start_shape");
        if (packet.index !== message.content.length) fail("block_start_index");
        if (packet.index >= MAX_BLOCKS) fail("block_count_limit", "MMX_STREAM_LIMIT");
        block = { type: value.type };
        if (block.type === "text") {
          block.text = "";
          addText(value.text);
        } else if (block.type !== "thinking" && block.type !== "redacted_thinking") fail("block_type");
        phase = "content";
        return;
      }
      case "content_block_delta": {
        const delta = packet.delta;
        if (!block) fail("delta_without_block");
        if (packet.index !== message.content.length) fail("delta_index");
        if (!isRecord(delta)) fail("delta_shape");
        if (block.type === "text" && delta.type === "text_delta") addText(delta.text);
        else if (!(block.type === "thinking" && (
          (delta.type === "thinking_delta" && typeof delta.thinking === "string") ||
          (delta.type === "signature_delta" && typeof delta.signature === "string")))) {
          if (block.type === "text") fail("delta_for_text");
          fail(block.type === "thinking" ? "delta_for_thinking" : "delta_for_redacted");
        }
        return;
      }
      case "content_block_stop":
        if (!block) fail("stop_without_block");
        if (packet.index !== message.content.length) fail("stop_index");
        message.content.push(block);
        block = null;
        return;
      case "message_delta": {
        const delta = packet.delta;
        if (block) fail("terminal_with_open_block");
        if (!isRecord(delta)) fail("terminal_delta_shape");
        if (!reasons.has(delta.stop_reason)) fail("terminal_reason");
        if (delta.stop_sequence != null && (typeof delta.stop_sequence !== "string" || delta.stop_reason !== "stop_sequence")) fail("terminal_sequence");
        readUsage(packet.usage, false);
        message.stop_reason = delta.stop_reason;
        message.stop_sequence = delta.stop_sequence ?? null;
        phase = "terminal_delta";
        return;
      }
      default: fail("unsupported_event");
    }
  }

  return { consume, get phase() { return phase; }, finish() {
    if (!stopped) fail("missing_message_stop", "MMX_STREAM_INCOMPLETE");
    return message;
  } };
}

async function readMessageStream(response) {
  let reader;
  const accumulator = messageAccumulator();
  try {
    if (!response.ok) fail("http_status");
    if (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "text/event-stream") fail("response_mime");
    if (!response.body || response.body.locked) fail("response_reader");
    reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const line = Buffer.allocUnsafe(MAX_FRAME);
    let length = 0, frameBytes = 0, wireBytes = 0, afterCR = false, firstLine = true;
    let event = null, fields = [];

    function append(bytes) {
      frameBytes += bytes.length;
      if (frameBytes > MAX_FRAME) fail("frame_limit", "MMX_STREAM_LIMIT");
      line.set(bytes, length);
      length += bytes.length;
    }

    function endLine() {
      let value;
      try { value = decoder.decode(line.subarray(0, length)); } catch { fail("frame_encoding"); }
      length = 0;
      if (firstLine) {
        firstLine = false;
        if (value.startsWith("\uFEFF")) value = value.slice(1);
      }
      if (value === "") {
        if (fields.length) accumulator.consume(event, fields.join("\n"));
        fields = []; event = null; frameBytes = 0;
        return;
      }
      if (++frameBytes > MAX_FRAME) fail("frame_limit", "MMX_STREAM_LIMIT");
      const colon = value.indexOf(":");
      const name = colon < 0 ? value : value.slice(0, colon);
      let payload = colon < 0 ? "" : value.slice(colon + 1);
      if (payload.startsWith(" ")) payload = payload.slice(1);
      if (name === "data") fields.push(payload);
      if (name === "event") {
        if (event !== null) fail("duplicate_event_field");
        event = payload;
      }
    }

    for (;;) {
      let chunk;
      try { chunk = await reader.read(); } catch (error) { throw bodyReadFailure(error); }
      const { done, value } = chunk;
      if (done) break;
      if (!(value instanceof Uint8Array)) fail("chunk_type");
      wireBytes += value.length;
      if (wireBytes > MAX_WIRE) fail("wire_limit", "MMX_STREAM_LIMIT");
      let start = 0;
      for (let i = 0; i < value.length; i++) {
        const byte = value[i];
        if (afterCR) {
          afterCR = false;
          if (byte === 10) { start = i + 1; continue; }
        }
        if (byte !== 10 && byte !== 13) continue;
        append(value.subarray(start, i));
        endLine();
        afterCR = byte === 13;
        start = i + 1;
      }
      append(value.subarray(start));
    }
    if (length || fields.length || event !== null) fail("unfinished_frame", "MMX_STREAM_INCOMPLETE");
    return accumulator.finish();
  } catch (error) {
    if (reader) {
      try { void reader.cancel().catch(() => {}); } catch { /* Preserve the fixed failure below. */ }
    }
    if (error instanceof StreamFailure) {
      error.streamPhase = accumulator.phase;
      throw error;
    }
    if (error?.name === "AbortError") fail("body_aborted", "MMX_STREAM_ABORTED");
    fail("body_read");
  } finally {
    if (reader) reader.releaseLock();
  }
}

module.exports = { readMessageStream, isStreamDetail, isStreamPhase };
