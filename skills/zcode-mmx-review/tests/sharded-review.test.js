"use strict";
const { cleanEnv } = require("./support/env.js");
const { track, teardown } = require("./support/teardown.js");

const { test, describe, after } = require("node:test");
after(() => teardown());
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { archivedVersion, prepareShardedReview, verifyShardedReview } = require("../scripts/sharded-review.js");
const { buildRunPacket, ENTRY_COMPAT, ENTRY_VERSION, PLANNING, SKILLS,
  runOperation, verifyRun, resolveMaterialKind } = require("../scripts/review-run.js");
const { copyEntry, entry24KiB, digest } = require("./fixtures/real-archive.js");
const mmxFixture = require("../../mmx/tests/fixtures/native-budget-fixture.cjs");

const runner = path.resolve(__dirname, "../scripts/review-run.js");
const nativeDir = path.join(__dirname, "fixtures/native");
const packet = repeats => Buffer.from(JSON.stringify({
  facts: [{ id: "TEXT", text: "路径 / 文档 🖋\n".repeat(repeats) }],
  constraints: ["Assess only the supplied text."],
  goal: { request: "Check each text fragment.", acceptance: ["Check the local character set."], acceptance_scope: "per_shard" },
}));
const raw = packet(3600), legacyRaw = packet(1350);
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));

// The real wrappers run against two local native CLI fixtures. This driver is
// serialized into the private fixture directory so the child never imports
// the test suite (or the real provider CLI).
function nativeDriver(side, bin, fixtures) {
  const fs = require("node:fs"), path = require("node:path");
  const args = process.argv.slice(2);
  const arg = name => args[args.indexOf(name) + 1];
  if (side === "zcode" && args.includes("--version")) {
    return require(path.join(fixtures, "fake-zcode-cli.cjs")).run();
  }
  const prompt = side === "zcode" ? fs.readFileSync(arg("--attach"), "utf8") :
    JSON.parse(fs.readFileSync(arg("--messages-file"), "utf8"))[0].content;
  const match = prompt.match(/Shard coverage (S-[0-9]+): (AC-1)/);
  if (!match) throw new Error("shard acceptance marker missing from the observed delivery");
  const [line, id] = match;
  const scenario = JSON.parse(fs.readFileSync(path.join(bin, "scenario.json")));
  fs.appendFileSync(path.join(bin, side + ".attempts"), id + "\n");
  if (scenario.action === "hang" && id === "S-0001") { setTimeout(() => {}, 30000); return; }
  if (scenario.action === "unknown" && id === "S-0001" && side === "mmx") return;
  const findings = scenario.action === "fail" && id === "S-0001" && side === "mmx" ? [{
    kind: "confirmed_defect", severity: "P1", title: "Local contradiction", evidence_refs: [id],
    condition: "Contradictory fixture data", impact: "Acceptance fails", recommendation: "Correct the data",
  }] : [];
  const summary = "Checked: local characters; Not checkable: none." +
    (scenario.action === "no-attestation" && side === "zcode" ? "" : "\n" + line);
  const text = JSON.stringify({ version: 1, summary, findings });
  if (side === "mmx") {
    process.env.MMX_FAKE_MODEL = "MiniMax-M4";
    process.env.MMX_FAKE_TEXT = text;
    require(path.join(fixtures, "mmx"));
    return;
  }
  // Keep the existing fake's full process-isolation assertions and native
  // metadata; change only the two copies of its synthetic model response.
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = data => write(String(data).trimEnd().split("\n").map(record => {
    const event = JSON.parse(record);
    if (event.type === "turn.completed") event.payload.response = text;
    if (event.type === "result") event.response = text;
    return JSON.stringify(event) + "\n";
  }).join(""));
  require(path.join(fixtures, "fake-zcode-cli.cjs")).run("GLM-5.4");
}

function fixturePreloads(skills) {
  return ["zcode-mmx-review/tests/fixtures/native/offline-keychain.cjs", "mmx/tests/fixtures/native-budget-fixture.cjs"]
    .map(file => "--require=" + JSON.stringify(path.join(skills, file))).join(" ");
}
function setup(action = "pass", maxShards = 2, input = raw) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zmx-shard-offline-"));
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  for (const p of [bin, home, tmp]) fs.mkdirSync(p, { mode: 0o700 });
  const driver = path.join(bin, "driver.cjs");
  fs.writeFileSync(driver, "exports.main = " + nativeDriver.toString() + ";\n");
  fs.writeFileSync(path.join(bin, "scenario.json"), JSON.stringify({ action }));
  fs.writeFileSync(path.join(bin, "zcode"), "#!" + process.execPath + "\n// fake-zcode-cli.cjs fixture\nrequire(" +
    JSON.stringify(driver) + ").main('zcode', __dirname, " + JSON.stringify(nativeDir) + ");\n", { mode: 0o700 });
  mmxFixture.install(bin, driver, "main", ["mmx", bin, nativeDir]);
  const env = cleanEnv({ PATH: bin, HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    LANG: "C", NODE_OPTIONS: fixturePreloads(SKILLS) });
  const provider = require("./fixtures/native/provider-config.cjs").providerFixture(home);
  env.ZCODE_DATA_BASE_DIR = home;
  const packet = path.join(root, "input.json"), out = path.join(root, "审核 归档");
  fs.writeFileSync(packet, input);
  const args = [runner, "run", "--backend", "real", "--material-kind", "video", "--packet", packet, "--out", out,
    "--timeout-seconds", "20", "--timeout-reason", "Bounded local fixture", "--max-shards", String(maxShards)];
  return { root, bin, out, env, args, provider };
}
function run(box) {
  return spawnSync(process.execPath, box.args, { env: box.env, encoding: "utf8", timeout: 60000 });
}
function attempts(box, side) {
  const file = path.join(box.bin, side + ".attempts");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
}
function count(box, ids) {
  for (const side of ["zcode", "mmx"]) assert.deepEqual(attempts(box, side), ids);
}
function result(box, code) {
  const child = run(box);
  assert.equal(child.status, code, (child.stderr + child.stdout).slice(0, 2500));
  const verified = verifyShardedReview(box.out);
  assert.equal(verified.replay, "match");
  assert.equal(verified.compatible_entry_version, undefined);
  return json(path.join(box.out, "result.json"));
}

function legacyRound() {
  const box = setup("pass", 2, legacyRaw);
  const root = path.join(box.root, "legacy");
  box.args[0] = entry24KiB(root);
  box.env.NODE_OPTIONS = fixturePreloads(root);
  const child = run(box);
  assert.equal(child.status, 0, child.stderr + child.stdout);
  const verified = require(box.args[0]).verifyReviewArchive(box.out);
  assert.equal(verified.replay, "match", JSON.stringify(verified));
  assert.equal(verified.compatible_entry_version, undefined);
  return box;
}

// Start each variant from the same verified fixture. The parent seals the child
// manifests, so update them only after sealing the child requests and results.
function archivedShards(box, parentVersion, childVersions, { selection = parentVersion !== "0.4.7", coverage } = {}) {
  const out = fs.mkdtempSync(path.join(box.root, "archive-"));
  const { shards } = json(path.join(box.out, "result.json"));
  assert.equal(shards.length, childVersions.length);
  const omitted = new Set();
  if (!selection) omitted.add(path.join(box.out, "zcode-model-selection.json"));
  for (const [i, { id }] of shards.entries()) {
    if (childVersions[i] === "0.4.7") {
      for (const name of ["zcode-model-selection.json", "zcode-artifacts"]) omitted.add(path.join(box.out, "parts", id, "run", name));
    }
  }
  fs.cpSync(box.out, out, { recursive: true, filter: file => !omitted.has(file) });
  function write(file, record) {
    const bytes = JSON.stringify(record) + "\n";
    fs.writeFileSync(file, bytes);
    return createHash("sha256").update(bytes).digest("hex");
  }
  const manifest = json(path.join(out, "record-manifest.json"));
  if (!selection) delete manifest.files["zcode-model-selection.json"];
  for (const [i, { id }] of shards.entries()) {
    const version = childVersions[i];
    const prefix = "parts/" + id + "/run/";
    const run = path.join(out, prefix);
    const child = json(path.join(run, "record-manifest.json"));
    if (version === "0.4.7") {
      for (const name of Object.keys(child.files)) {
        if (name === "zcode-model-selection.json" || name.startsWith("zcode-artifacts/")) delete child.files[name];
      }
    }
    for (const name of ["request.json", "result.json"]) {
      const file = path.join(run, name);
      const record = json(file);
      record.entry_version = version ?? ENTRY_VERSION;
      if (name === "request.json") {
        record.adjudication_code["review-run.js"] = version ? ENTRY_COMPAT[version]["review-run.js"] : digest(runner);
        if (!version) record.planning = PLANNING;
        else if (version !== "0.6.0") delete record.planning;
      }
      child.files[name] = write(file, record);
    }
    manifest.files[prefix + "record-manifest.json"] = write(path.join(run, "record-manifest.json"), child);
    const verified = verifyRun(run);
    assert.equal(verified.replay, "match", id);
    assert.equal(verified.compatible_entry_version, version, id);
  }
  const file = path.join(out, "sharded-request.json");
  const request = json(file);
  if (parentVersion) {
    request.code.sharding = ENTRY_COMPAT[parentVersion].sharding;
    request.code.coverage = ENTRY_COMPAT[parentVersion].coverage;
    if (parentVersion === "0.6.0") request.entry_version = parentVersion;
    else {
      delete request.entry_version;
      delete request.planning;
    }
  }
  if (coverage) request.code.coverage = coverage;
  manifest.files["sharded-request.json"] = write(file, request);
  write(path.join(out, "record-manifest.json"), manifest);
  return out;
}

test("archivedVersion binds the parent, forbidden records and every verified child to one entry", () => {
  const table = { old: { sharding: "shared", forbiddenRecord: "selection" }, next: { sharding: "shared", forbiddenRecord: null } };
  const legacy = { code: { sharding: "shared" } };
  const old = { compatible_entry_version: "old" }, next = { compatible_entry_version: "next" };
  const lookup = (request, children, files = {}) => archivedVersion(request, files, children, table);
  assert.equal(lookup(legacy, [old, old]), "old");
  assert.equal(lookup({ code: { sharding: "other" } }, [old]), undefined);
  assert.equal(lookup(legacy, [old], { selection: "digest" }), undefined);
  assert.equal(lookup(legacy, [old, next]), undefined);
  assert.equal(lookup(legacy, [old, {}]), undefined);
  assert.equal(lookup({ ...legacy, entry_version: "old" }, [next]), undefined);
  assert.equal(lookup({ ...legacy, entry_version: "next" }, [next], { selection: "digest" }), "next");
  assert.equal(lookup({ ...legacy, entry_version: "current" }, []), undefined);
  assert.equal(lookup({ ...legacy, entry_version: "next" }, []), "next");
  assert.equal(lookup(legacy, []), "old");
});

test("24 KiB planning reproduces the bc93ce8 plan and packet bytes", () => {
  const planning = { attachment_budget_bytes: 24576, max_shard_bytes: 24576 };
  const { plan, packets, promptBytes } = prepareShardedReview(legacyRaw, { maxShards: 2, planning });
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  assert.equal(hash(JSON.stringify(plan)), "d42d373a4ac5bfad3ce2782bfee4ea7c7086e9ea4a6ca9adaa544e7828787680");
  assert.deepEqual(packets.map(hash), [
    "3a5eaafe00239dcf39445d2123d70dd6dbb68be0865f88dc3748b3f04e35d2c6",
    "858efcd400826fa35cb674486b6f898844bb9cf625c6e5d9213dcf0fd1262a62",
  ]);
  assert.deepEqual(promptBytes, [24574, 20065]);
});

test("planning binds UTF-8 bytes, common context and the complete per-side prompt", () => {
  const p = prepareShardedReview(raw, { maxShards: 2 });
  const other = prepareShardedReview(raw, { maxShards: 2, roundId: "a".repeat(32) });
  assert.deepEqual(p.promptBytes, other.promptBytes);
  assert.notDeepEqual(p.packets[0], other.packets[0], "each parent round binds different payload bytes");
  assert.equal(p.shardCount, 2);
  for (const [i, packet] of p.packets.entries()) {
    const part = JSON.parse(packet), source = JSON.parse(raw);
    assert.deepEqual(part.goal, source.goal);
    assert.ok(part.constraints.includes(source.constraints[0]));
    assert.ok(part.facts[0].text.includes(p.plan.shards[i].sha256));
    assert.ok(p.promptBytes[i] > 24576 && p.promptBytes[i] <= PLANNING.attachment_budget_bytes);
    assert.equal(Buffer.byteLength(buildRunPacket(packet).prompt), p.promptBytes[i]);
    assert.ok(!part.facts[0].text.includes("\ufffd"));
  }
  assert.throws(() => prepareShardedReview(raw, { maxShards: 1 }), /budget/);
});

test("replay planning independently bounds rendered attachments and raw shard bytes", () => {
  const prepare = planning => prepareShardedReview(raw, { maxShards: 16, planning });
  const live = prepare();
  const smaller = prepare({ attachment_budget_bytes: 16000, max_shard_bytes: 24576 });
  assert.ok(smaller.promptBytes.every(bytes => bytes <= 16000));
  assert.ok(smaller.shardBytes < live.shardBytes);
  const capped = prepare({ attachment_budget_bytes: 24576, max_shard_bytes: 8192 });
  assert.equal(capped.shardBytes, 8192);
  assert.throws(() => prepare({ attachment_budget_bytes: 2048, max_shard_bytes: 24576 }), /2 KiB limit/);
  assert.deepEqual(prepare().plan, live.plan);
});

test("goal acceptance scope is validated and bound to canonical input bytes", () => {
  const source = JSON.parse(raw);
  const build = () => buildRunPacket(Buffer.from(JSON.stringify(source)));
  const local = build();
  source.goal.acceptance_scope = "whole_document";
  assert.notDeepEqual(local.materialBytes, build().materialBytes);
  source.goal.acceptance_scope = "any";
  assert.throws(build, /goal.acceptance_scope/);
  delete source.goal.acceptance_scope;
  assert.equal(Object.hasOwn(JSON.parse(build().material), "acceptance_scope"), false);
});

describe("shard orchestration with isolated native CLI fixtures", {
  skip: process.platform === "win32" && "native test launchers are POSIX executables",
}, () => {
  test("video shards inherit default or explicit timeouts and preserve caller reasons and private evidence", () => {
    for (const [timeout, wrapper, reason] of [[900, "930", undefined], [20, "50", "Bounded local fixture"]]) {
      const box = setup();
      if (reason === undefined) box.args.splice(box.args.indexOf("--timeout-seconds"), 4);
      box.args.push("--profile", "video");
      const review = result(box, 0);
      count(box, ["S-0001", "S-0002"]);
      const parent = json(path.join(box.out, "sharded-request.json"));
      assert.equal(parent.entry_version, ENTRY_VERSION);
      assert.deepEqual(parent.planning, PLANNING);
      assert.equal(parent.material_kind, "video");
      assert.equal(review.material_kind, undefined);
      assert.equal(parent.operation?.material_kind, undefined);
      assert.equal(parent.timeout_seconds, timeout);
      assert.equal(parent.operation?.timeout_reason, reason);
      assert.equal(review.operation?.timeout_reason, reason);
      assert.ok(json(path.join(box.out, "record-manifest.json")).files["zcode-model-selection.json"]);
      for (const shard of review.shards) {
        const root = path.join(box.out, "parts", shard.id, "run");
        const request = json(path.join(root, "request.json"));
        assert.deepEqual(request.planning, parent.planning);
        assert.equal(request.material_kind, parent.material_kind);
        for (const record of [request, json(path.join(root, "result.json"))]) {
          assert.equal(record.timeout_seconds, parent.timeout_seconds);
          assert.equal(record.operation?.timeout_reason, reason);
        }
        assert.equal(request.argv.mmx[request.argv.mmx.indexOf("--wrap-timeout") + 1], wrapper);
        const files = json(path.join(root, "record-manifest.json")).files;
        assert.ok(files["zcode-model-selection.json"] && files["zcode-artifacts/receipt.json"]);
        assert.equal(json(path.join(root, "zcode-model-selection.json")).host_default.source, "default");
        assert.equal(json(path.join(root, "zcode-stdout.json")).artifacts_dir, path.join(root, "zcode-artifacts"));
      }
      fs.appendFileSync(path.join(box.out, "parts/S-0002/run/zcode-artifacts/stderr.log"), "change");
      assert.equal(verifyShardedReview(box.out).integrity, "corrupt");
    }
  });
  test("sharded retries inherit the kind and resealed material_kind or planning changes mismatch", () => {
    const box = setup();
    result(box, 0);
    const retry = { backend: "real", retryFrom: box.out, retryReason: "local fixture" };
    assert.ok(runOperation(retry).retry);
    assert.equal(resolveMaterialKind(retry), "video");
    assert.throws(() => resolveMaterialKind({ ...retry, materialKind: "plan" }), /--material-kind differs/);
    const file = path.join(box.out, "sharded-request.json"), parent = json(file);
    const manifest = path.join(box.out, "record-manifest.json"), record = json(manifest);
    for (const [key, value] of [["material_kind", undefined], ["material_kind", "invalid"], ["material_kind", "plan"],
      ["planning", undefined], ["planning", { ...PLANNING, max_shard_bytes: 8192 }]]) {
      const bytes = JSON.stringify({ ...parent, [key]: value });
      fs.writeFileSync(file, bytes);
      record.files["sharded-request.json"] = createHash("sha256").update(bytes).digest("hex");
      fs.writeFileSync(manifest, JSON.stringify(record));
      const verified = verifyShardedReview(box.out);
      assert.equal(verified.replay, "mismatch");
      assert.ok(verified.problems.some(p => p.includes(key)));
    }
    count(box, ["S-0001", "S-0002"]);
  });

  test("resealed child planning changes mismatch even with a matching parent manifest", () => {
    const box = setup();
    result(box, 0);
    const prefix = "parts/S-0001/run/", run = path.join(box.out, prefix);
    const request = json(path.join(run, "request.json"));
    const child = json(path.join(run, "record-manifest.json")), parent = json(path.join(box.out, "record-manifest.json"));
    function write(dir, name, record) {
      const bytes = JSON.stringify(record);
      fs.writeFileSync(path.join(dir, name), bytes);
      return createHash("sha256").update(bytes).digest("hex");
    }
    for (const planning of [undefined, { ...PLANNING, attachment_budget_bytes: 8192 }]) {
      child.files["request.json"] = write(run, "request.json", { ...request, planning });
      parent.files[prefix + "record-manifest.json"] = write(run, "record-manifest.json", child);
      write(box.out, "record-manifest.json", parent);
      const verified = verifyShardedReview(box.out);
      assert.equal(verified.integrity, "ok");
      assert.equal(verified.replay, "mismatch");
      assert.ok(verified.problems.some(p => p.includes("planning")));
    }
  });

  test("every shard and every shard of a retried round pin the same model", () => {
    const box = setup();
    Object.assign(box.provider.selection, { modelId: "GLM-5.3-Flash", options: { reasoningLevel: "low" } });
    box.provider.save();
    const host = fs.readFileSync(box.provider.file);
    const first = box.out;
    result(box, 0);
    box.out = first + "-retry";
    box.args[box.args.indexOf("--out") + 1] = box.out;
    box.args.push("--retry-from", first, "--retry-reason", "local fixture");
    assert.ok(result(box, 0).operation.retry);
    for (const out of [first, box.out]) {
      assert.equal(json(path.join(out, "zcode-model-selection.json")).override_active, true);
      for (const id of ["S-0001", "S-0002"]) {
        const shard = path.join(out, "parts", id, "run"), { zcode } = json(path.join(shard, "request.json")).argv;
        assert.deepEqual(zcode.slice(-6), ["--provider", "bigmodel-api", "--model", "GLM-5.4", "--reasoning-level", "max"]);
        const receipt = json(path.join(shard, "zcode-stdout.json"));
        assert.deepEqual([receipt.provider, receipt.model, receipt.requested_reasoning_level], ["bigmodel-api", "GLM-5.4", "max"]);
      }
    }
    count(box, ["S-0001", "S-0002", "S-0001", "S-0002"]);
    assert.deepEqual(fs.readFileSync(box.provider.file), host);
  });

  test("all children replay, preserve proofs and never resubmit an existing directory", () => {
    const box = setup();
    const pass = result(box, 0);
    assert.equal(pass.review_gate, "PASS");
    assert.equal(pass.coverage.covered_shards, 2);
    count(box, ["S-0001", "S-0002"]);
    assert.equal(run(box).status, 2);
    count(box, ["S-0001", "S-0002"]);
    const first = path.join(box.out, "parts/S-0001/run");
    const second = path.join(box.out, "parts/S-0002/run");
    fs.renameSync(first, path.join(box.root, "first-child"));
    fs.renameSync(second, first);
    assert.equal(verifyShardedReview(box.out).exit_code, 2);
    count(box, ["S-0001", "S-0002"]);
  });
  test("an entry-only release replays the previous two-shard archive but refuses retry", () => {
    const box = setup();
    function copy(name, version, row) {
      const entry = copyEntry(path.join(box.root, name));
      let source = fs.readFileSync(entry, "utf8").replace(`const ENTRY_VERSION = "${ENTRY_VERSION}"`, `const ENTRY_VERSION = "${version}"`);
      if (row) source = source.replace("const ENTRY_COMPAT = Object.freeze({", `$&\n  "9.0.0": ${JSON.stringify(row)},`);
      fs.writeFileSync(entry, source);
      return entry;
    }
    const old = copy("old", "9.0.0");
    box.args[0] = old;
    box.env.NODE_OPTIONS = fixturePreloads(path.join(box.root, "old"));
    const child = run(box);
    assert.equal(child.status, 0, child.stderr);
    const parent = json(path.join(box.out, "sharded-request.json"));
    assert.equal(parent.entry_version, "9.0.0");
    assert.equal(parent.shard_count, 2);
    const request = json(path.join(box.out, "parts/S-0001/run/request.json"));
    const next = copy("new", "9.1.0", { ...request.adjudication_code, ...parent.code, planning: parent.planning, forbiddenRecord: null });
    const sharding = entry => fs.readFileSync(path.join(path.dirname(entry), "sharded-review.js"));
    assert.deepEqual(sharding(old), sharding(next));
    const newer = require(next);
    assert.equal(newer.ENTRY_VERSION, "9.1.0");
    const verified = newer.verifyReviewArchive(box.out);
    assert.equal(verified.replay, "match", JSON.stringify(verified));
    assert.equal(verified.compatible_entry_version, "9.0.0");
    assert.throws(() => newer.runOperation({ backend: "real", retryFrom: box.out, retryReason: "local fixture" }),
      /retry requires a terminal archive that replays under the matching backend and version/);
    count(box, ["S-0001", "S-0002"]);
  });
  test("all pinned sharded archives replay locally and refuse retry before dispatch", () => {
    const current = setup(), legacy = legacyRound();
    result(current, 0);
    for (const version of ["0.6.0", "0.5.1", "0.5.0", "0.4.7"]) {
      const box = version === "0.6.0" ? current : legacy;
      const dir = archivedShards(box, version, [version, version]);
      const verified = verifyShardedReview(dir);
      assert.equal(verified.exit_code, 0, JSON.stringify(verified));
      assert.equal(verified.replay, "match");
      assert.equal(verified.compatible_entry_version, version);
      assert.throws(() => runOperation({ backend: "real", retryFrom: dir, retryReason: "local fixture" }), {
        message: "retry requires a terminal archive that replays under the matching backend and version",
      });
    }
    for (const box of [current, legacy]) count(box, ["S-0001", "S-0002"]);
  });
  test("sharded compatibility requires one matching generation, parent evidence and coverage code", () => {
    const box = legacyRound();
    for (const [parent, children, options, drifted] of [
      ["0.5.0", ["0.4.7", "0.5.0"], {}, "sharding"],
      ["0.4.7", ["0.5.0", "0.5.0"], {}, "sharding"],
      ["0.5.0", ["0.5.0", undefined], {}, "sharding"],
      [undefined, ["0.5.0", "0.5.0"], {}, "review-run.js"],
      ["0.4.7", ["0.4.7", "0.4.7"], { selection: true }, "sharding"],
      ["0.5.0", ["0.5.0", "0.5.0"], { coverage: "0".repeat(64) }, "coverage"],
      ["0.5.0", ["0.5.0", "0.5.0"], { coverage: digest(require.resolve("../scripts/shard-coverage.js")) }, "coverage"],
    ]) {
      const dir = archivedShards(box, parent, children, options);
      const verified = verifyShardedReview(dir);
      assert.equal(verified.integrity, "ok", JSON.stringify(verified));
      assert.equal(verified.replay, "version_drift", JSON.stringify({ parent, children, options }));
      assert.equal(verified.exit_code, 2);
      assert.ok(verified.drifted.includes(drifted));
    }
    const dir = archivedShards(box, "0.5.0", ["0.5.0", "0.5.0"]);
    const changed = copyEntry(path.join(box.root, "changed"));
    fs.appendFileSync(path.join(path.dirname(changed), "shard-coverage.js"), "\n");
    const verified = require(changed).verifyReviewArchive(dir);
    assert.equal(verified.replay, "version_drift");
    assert.deepEqual(verified.drifted, ["coverage"]);
    count(box, ["S-0001", "S-0002"]);
  });
  test("an intact older sharded archive reports version drift and still rejects content changes", () => {
    const box = setup();
    result(box, 0);
    const requestFile = path.join(box.out, "sharded-request.json");
    const manifestFile = path.join(box.out, "record-manifest.json");
    const request = json(requestFile);
    request.code.sharding = "0".repeat(64);
    fs.writeFileSync(requestFile, JSON.stringify(request));
    const manifest = json(manifestFile);
    manifest.files["sharded-request.json"] = require("node:crypto").createHash("sha256")
      .update(fs.readFileSync(requestFile)).digest("hex");
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    const verified = verifyShardedReview(box.out);
    assert.equal(verified.integrity, "ok");
    assert.equal(verified.replay, "version_drift");
    assert.equal(verified.exit_code, 2);
    fs.appendFileSync(path.join(box.out, "parts/S-0001/run/zcode-stdout.json"), "changed");
    assert.equal(verifyShardedReview(box.out).integrity, "corrupt");
    count(box, ["S-0001", "S-0002"]);
  });
  test("insufficient budget rejects before an output or native attempt exists", () => {
    const box = setup("pass", 1);
    assert.equal(run(box).status, 2);
    assert.equal(fs.existsSync(box.out), false);
    count(box, []);
  });
  for (const scope of [undefined, "whole_document"]) {
    test("whole-document uniqueness cannot pass on unanimous local votes: " + (scope ?? "default"), () => {
      const source = JSON.parse(raw);
      source.goal = { request: "Check identifiers across this document.", acceptance: ["Every identifier is unique across all records."] };
      if (scope) source.goal.acceptance_scope = scope;
      source.facts[0].text = "DUPLICATE-ID\n" + source.facts[0].text + "\nDUPLICATE-ID";
      const input = Buffer.from(JSON.stringify(source));
      const prepared = prepareShardedReview(input, { maxShards: 2 });
      assert.equal(prepared.shardCount, 2);
      assert.ok(prepared.packets.every(buffer => JSON.parse(buffer).facts[0].text.includes("DUPLICATE-ID")));
      const box = setup("pass", 2, input), r = result(box, 2);
      assert.equal(r.acceptance_scope, "whole_document");
      assert.equal(r.delivery_complete, true);
      assert.equal(r.coverage.coverage_complete, true);
      assert.equal(r.round_status, "COMPLETED");
      assert.equal(r.review_gate, "NOT_EVALUATED");
      for (const shard of r.shards) for (const side of ["zcode", "mmx"]) {
        assert.equal(shard.providers[side].gate, "PASS");
      }
      count(box, ["S-0001", "S-0002"]);
    });
  }
  test("a confirmed local defect remains FAIL for a whole-document requirement", () => {
    const source = JSON.parse(raw);
    source.goal.acceptance_scope = "whole_document";
    const r = result(setup("fail", 2, Buffer.from(JSON.stringify(source))), 1);
    assert.equal(r.review_gate, "FAIL");
  });
  test("missing coverage declarations prevent a synthesized PASS", () => {
    const box = setup("no-attestation"), r = result(box, 2);
    assert.equal(r.review_gate, "NOT_EVALUATED");
    assert.equal(r.coverage.covered_shards, 0);
    count(box, ["S-0001", "S-0002"]);
  });
  test("a bound P1 survives aggregation", () => {
    const box = setup("fail"), r = result(box, 1);
    assert.equal(r.review_gate, "FAIL");
    assert.equal(r.shards[0].providers.mmx.gate, "FAIL");
    count(box, ["S-0001", "S-0002"]);
  });
  test("incomplete native response retains evidence and stops the following shard", () => {
    const box = setup("unknown"), r = result(box, 2);
    assert.equal(r.review_gate, "NOT_EVALUATED");
    assert.ok(r.coverage.missing_shards.includes("S-0002"));
    count(box, ["S-0001"]);
    fs.mkdirSync(path.join(box.out, "parts", "extra"));
    assert.equal(verifyShardedReview(box.out).exit_code, 2);
  });
  test("cancellation retains the partial archive and never dispatches the next shard", { timeout: 55000 }, async t => {
    const box = setup("hang");
    const child = spawn(process.execPath, box.args, { env: box.env, stdio: "ignore" });
    const ended = once(child, "close");
    track(child);
    t.after(() => teardown());
    for (let i = 0; i < 250; i++) {
      if (attempts(box, "zcode").length && attempts(box, "mmx").length) break;
      if (child.exitCode !== null) break;
      await delay(40);
    }
    count(box, ["S-0001"]);
    child.kill("SIGTERM");
    assert.deepEqual(await ended, [2, null]);
    assert.equal(json(path.join(box.out, "result.json")).cancelled, true);
    assert.equal(verifyShardedReview(box.out).replay, "match");
    count(box, ["S-0001"]);
  });
});
