"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

function providerFixture(home) {
  const file = path.join(home, ".zcode", "v2", "provider_config.json");
  const secret = randomUUID();
  const selection = { providerId: "bigmodel-api", modelId: "GLM-5.4", options: { reasoningLevel: "max" } };
  const config = { config: { defaultModelSelection: selection },
    providerRules: [{ config: { access: { apiKey: secret } } }] };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(config), { flag: "wx", mode: 0o600 });
  return { file, secret, selection, config };
}

module.exports = { providerFixture };
