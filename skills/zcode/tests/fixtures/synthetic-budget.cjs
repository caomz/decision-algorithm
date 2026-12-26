"use strict";

// The fake CLIs use canned native events and do no I/O. Exercise the
// production pre-dispatch hook against a local, in-memory HTTP transport.
new Request("data:,");
const { currentDispatcher } = require("../../scripts/request-budget.js");
currentDispatcher().dispatch = () => true;
globalThis.fetch = (_input, init) => init.dispatcher.dispatch({ method: init.method });
require("../../scripts/request-budget-preload.cjs");
const send = model => fetch("http://offline.invalid/v1/messages", { method: "POST", body: JSON.stringify({ model, max_tokens: 1 }) });
if (process.env.ZCODE_WRAPPER_MODEL_OVERRIDE === undefined) send();
// Like the CLI: take the default selection from the provider file, then dispatch with it.
else require("node:fs/promises").readFile(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, "utf8")
  .then(text => send(JSON.parse(text).config.defaultModelSelection.modelId)).catch(() => { process.exitCode = 1; });
