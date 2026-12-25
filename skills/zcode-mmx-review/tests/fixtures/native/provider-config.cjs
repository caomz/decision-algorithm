"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

function providerFixture(home) {
  const file = path.join(home, ".zcode", "v2", "provider_config.json");
  const secret = randomUUID();
  const selection = { providerId: "bigmodel-api", modelId: "GLM-5.4", options: { reasoningLevel: "max" } };
  // The structure and key order zcode-runtime 0.17.1 writes itself.
  const provider = { providerId: "bigmodel-api", templateId: "bigmodel-api", providerName: "BigModel", enabled: true,
    config: { group: "standard-personal", access: { type: "api-key", apiKey: secret }, personalModelIds: ["GLM-5.3-Flash", "GLM-5.4"] } };
  const models = { providerModelRules: [], manualProviderModelRules: [] };
  const config = { schemaVersion: 1, config: { providerOrder: ["bigmodel-api"], providerConfigRules: { providerRules: [provider] },
    modelConfigRules: models, defaultModelSelection: selection } };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(config), { flag: "wx", mode: 0o600 });
  return { file, secret, selection, provider, models, config, save: () => fs.writeFileSync(file, JSON.stringify(config)) };
}

module.exports = { providerFixture };
