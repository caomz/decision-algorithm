require("./support/env.js");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { track, teardown } = require("./support/teardown.js");
const wrapper = require.resolve("../scripts/zcode-chat.js");
const { openRawStream, readRawStream } = require(wrapper);
const rawFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "raw-")), "stdout.ndjson.gz");

async function flushed(file, length) {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    if (fs.existsSync(file)) {
      const read = readRawStream(file);
      if (read.data.length >= length) return read;
    }
    await delay(10);
  }
  assert.fail("did not flush " + length + " bytes");
}

test("SIGKILL after three 1 MiB flushes preserves the exact input prefix", { timeout: 15000 }, async t => {
  const file = rawFile();
  const code = 'const raw = require(process.argv[1]).openRawStream(process.argv[2]); process.stdin.on("data", raw.write);';
  const child = track(spawn(process.execPath, ["-e", code, wrapper, file], { timeout: 12000, killSignal: "SIGKILL" }));
  t.after(() => teardown());
  const closed = once(child, "close");
  const size = 1024 * 1024;
  const input = Buffer.concat([Buffer.alloc(size, 65), Buffer.alloc(size, 66), Buffer.alloc(size, 67), Buffer.from("tail")]);
  for (let offset = 0; offset < 3 * size; offset += size) {
    child.stdin.write(input.subarray(offset, offset === 2 * size ? input.length : offset + size));
    await flushed(file, offset + size);
  }
  assert.ok(child.kill("SIGKILL"));
  assert.equal((await closed)[1], "SIGKILL");
  const bytes = fs.readFileSync(file);
  assert.throws(() => zlib.gunzipSync(bytes));
  const read = readRawStream(file);
  assert.equal(read.complete, false);
  assert.equal(read.compressed_bytes, bytes.length);
  assert.ok(read.data.length >= 3 * size);
  assert.ok(read.data.equals(input.subarray(0, read.data.length)));
});

test("each missing gzip trailer byte fails strict decompression even with all data recovered", () => {
  const file = rawFile();
  const data = Buffer.from('{"type":"session.updated","text":"中文🌟"}\n'.repeat(1000));
  const bytes = zlib.gzipSync(data);
  for (let missing = 1; missing <= 8; missing++) {
    const truncated = bytes.subarray(0, -missing);
    fs.writeFileSync(file, truncated);
    assert.throws(() => zlib.gunzipSync(truncated));
    assert.deepEqual(readRawStream(file), { complete: false, data, compressed_bytes: truncated.length });
  }
});

test("strict and diagnostic reads both enforce the 64 MiB limit", () => {
  const file = rawFile();
  const bytes = zlib.gzipSync(Buffer.alloc(64 * 1024 * 1024 + 1));
  fs.writeFileSync(file, bytes);
  const read = readRawStream(file);
  assert.equal(read.complete, false);
  assert.equal(read.data.length, 0);
  assert.equal(read.compressed_bytes, bytes.length);
});

test("timer flushes before finish and repeated finish returns the same promise and bytes", { timeout: 5000 }, async () => {
  const file = rawFile();
  const raw = openRawStream(file, { flushMs: 20 });
  const data = Buffer.from("small event\n");
  raw.write(data);
  const prefix = await flushed(file, data.length);
  assert.equal(prefix.complete, false);
  assert.deepEqual(prefix.data, data);
  const first = raw.finish();
  assert.equal(raw.finish(), first);
  assert.equal((await first).complete, true);
  const bytes = fs.readFileSync(file);
  assert.deepEqual(zlib.gunzipSync(bytes), data);
  assert.equal(raw.finish(), first);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test("a valid gzip with the same length but a different digest fails readback", { timeout: 5000 }, async () => {
  const file = rawFile();
  const raw = openRawStream(file, { flushBytes: 4 });
  raw.write(Buffer.from("abcd"));
  await flushed(file, 4);
  fs.renameSync(file, file + ".original");
  fs.writeFileSync(file, zlib.gzipSync("abce"), { flag: "wx" });
  assert.equal((await raw.finish()).complete, false);
});
