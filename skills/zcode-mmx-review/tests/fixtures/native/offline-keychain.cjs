"use strict";

// The offline review fixtures never touch the user's real Keychain.
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const wrapper = path.resolve(__dirname, "../../../../zcode/scripts/zcode-chat.js");
const mmxWrapper = path.resolve(__dirname, "../../../../mmx/scripts/mmx-chat.js");
require("../../../../zcode/tests/fixtures/install-budget-test.cjs");

if ([wrapper, mmxWrapper].includes(process.argv[1])) {
  if (process.argv[1] === mmxWrapper) os.userInfo = () => ({ homedir: process.env.HOME });
  const spawnSync = cp.spawnSync;
  cp.spawnSync = function (command, args, options) {
    if (command !== "/usr/bin/security") return spawnSync(command, args, options);
    if (process.argv[1] === mmxWrapper) {
      if (args[0] !== "find-generic-password" || args[2] !== "io.mmx.cli.text-failover") {
        throw new Error("unexpected MMX keychain operation in offline test");
      }
      const bin = process.env.PATH.split(path.delimiter)[0];
      fs.appendFileSync(path.join(bin, "mmx-keychain-reads"), "offline fixture\n");
      const scenario = JSON.parse(fs.readFileSync(path.join(bin, "scenario.json")));
      if (!scenario.poolResponses) return { status: 44, stdout: "" };
      return { status: 0, stdout: JSON.stringify(["A", "B", "C"].map(slot => ({
        region: "cn", key: "sk-cp-" + slot.repeat(119),
      }))) };
    }
    if (JSON.stringify(args) !== JSON.stringify(["default-keychain", "-d", "user"])) {
      throw new Error("unexpected keychain operation in offline test");
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empty-keychain-"));
    const file = path.join(dir, "offline.keychain-db");
    fs.writeFileSync(file, "", { mode: 0o600 });
    return { status: 0, stdout: JSON.stringify(file) };
  };
} else {
  const spawn = cp.spawn;
  cp.spawn = function (command, args, options) {
    if (command === process.execPath && args.some(arg => arg === wrapper || arg === mmxWrapper)) {
      return spawn(command, ["--require", __filename, ...args], options);
    }
    return spawn(command, args, options);
  };
}
