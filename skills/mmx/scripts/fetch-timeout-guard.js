"use strict";
// Preloaded into the mmx-cli child by mmx-chat.js (`node --require`).
// Node's built-in fetch (undici) gives up when response headers take longer
// than 300 s, and a non-streaming MiniMax reply sends its headers only once
// the reply is complete. Apply the request's validated budget to the existing
// dispatcher at the model fetch. The audited CLI may select a ProxyAgent later
// in its startup. Resolve that dispatcher at send time to retain proxy/TLS.
const fs = require("node:fs");
const target = process.env.MMX_CHAT_UNDICI_PATH;
const statusFile = process.env.MMX_CHAT_FETCH_GUARD_STATUS;
const keyRecord = process.env.MMX_CHAT_KEY_RECORD;
delete process.env.MMX_CHAT_KEY_RECORD;
// Workers and forks inherit --require and the environment. Only the original
// CLI process acknowledges this wrapper; descendants initialize independently.
delete process.env.MMX_CHAT_FETCH_GUARD_STATUS;
try {
  if (!target) throw new Error("guard target missing");
  // Initialize Node's lazy web globals before selecting the npm dispatcher.
  // Node with undici 8 initializes the legacy dispatcher slot on first use.
  new Headers();
  const { Agent, setGlobalDispatcher, getGlobalDispatcher, fetch } = require(target);
  setGlobalDispatcher(new Agent({ headersTimeout: 0, bodyTimeout: 0 }));
  if (process.env.MMX_CHAT_NATIVE_CLAIM) {
    const budget = require("./mmx-native-budget.js");
    if (statusFile) {
      const path = require("node:path");
      const { createHash } = require("node:crypto");
      const entry = fs.realpathSync(process.argv[1]);
      const digest = createHash("sha256").update(fs.readFileSync(entry)).digest("hex");
      if (digest !== process.env.MMX_CHAT_NATIVE_ENTRY_SHA256 ||
          !budget.auditedEntryVersion(entry, path.dirname(path.dirname(entry)), digest)) {
        throw new Error("native entry changed");
      }
    }
    const waitMs = Number(process.env.MMX_CHAT_NATIVE_WAIT_MS);
    if (!Number.isSafeInteger(waitMs) || waitMs < 1000 || waitMs > 3600000 ||
        typeof getGlobalDispatcher !== "function" || typeof fetch !== "function") throw new Error("invalid native response wait");
    const credential = keyRecord === undefined ? null : budget.parseKeyPool(keyRecord)[0];
    if (credential && !statusFile) throw new Error("key pool requires an audited CLI launch");
    if (credential) {
      // Set the CLI's in-memory arguments after entry verification. The key
      // never appears in the OS argv or in an mmx config file.
      process.argv.splice(2, 0, "--api-key", credential.key, "--region", credential.region, "--base-url", credential.origin);
      delete process.env.MINIMAX_VERBOSE;
    }
    budget.installFetchBudget(process.env.MMX_CHAT_NATIVE_CLAIM,
      Number(process.env.MMX_CHAT_NATIVE_MAX_TOKENS), globalThis,
      { ms: waitMs, currentDispatcher: getGlobalDispatcher, send: fetch, streamMessages: true }, credential);
  }
  if (statusFile) {
    fs.writeFileSync(statusFile, "applied\n", { flag: "wx", mode: 0o600 });
  }
} catch {
  // No dependency paths, upstream text, configuration or credentials on stderr.
  // Exiting here stops Node before evaluating the paid CLI entry point.
  process.stderr.write("MMX fetch timeout guard could not initialize.\n");
  process.exit(78);
}
