import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateAgentConfig } from "../../core/agent/upstream-config.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const config = JSON.parse(
  await readFile(path.join(ROOT, "shared/config/agent.json"), "utf8"),
);

const CLIENTS = ["react", "wpf", "discord"];

// Keys that must be identical for every client. Channels and allowlists are
// deliberately absent: they are transport and security boundaries, not policy.
const SHARED_POLICY_KEYS = [
  "historyLimit",
  "memoryMode",
  "memoryFailure",
  "maxMemories",
  "fallbackMemories",
  "memoryPrompt",
  "channelPromptOrder",
  "memorySource",
];

test("every client shares one behavioural policy", () => {
  const canonical = config.clientPolicies.react;
  assert.ok(canonical, "react policy exists");

  for (const clientId of CLIENTS.slice(1)) {
    const policy = config.clientPolicies[clientId];
    assert.ok(policy, `${clientId} policy exists`);
    for (const key of SHARED_POLICY_KEYS) {
      assert.deepEqual(
        policy[key],
        canonical[key],
        `${clientId}.${key} must match react's policy`,
      );
    }
  }

  // The concrete values the plan settled on, asserted explicitly so a silent
  // edit that keeps the clients "equal but wrong" still fails.
  for (const clientId of CLIENTS) {
    const policy = config.clientPolicies[clientId];
    assert.equal(policy.historyLimit, 7, `${clientId} historyLimit`);
    assert.equal(policy.memoryMode, "relevant", `${clientId} memoryMode`);
    assert.equal(policy.memoryFailure, "fail", `${clientId} memoryFailure`);
    assert.equal(policy.maxMemories, 8, `${clientId} maxMemories`);
    assert.equal(policy.fallbackMemories, 5, `${clientId} fallbackMemories`);
    assert.deepEqual(policy.channelPromptOrder, ["channel", "memory"], `${clientId} order`);
    assert.equal(policy.memorySource, "vault", `${clientId} memorySource`);
  }
});

test("personality, overlay and generation options are uniform", () => {
  const personalities = Object.values(config.personalityPaths);
  assert.deepEqual(new Set(personalities), new Set(["apps/web/src/Personality.md"]));

  const overlays = Object.values(config.runtimeOverlayPaths);
  assert.deepEqual(new Set(overlays), new Set(["shared/personality/react-runtime.md"]));

  const chatOptions = CLIENTS.map((clientId) => config.generationOptions[clientId].chat);
  for (const options of chatOptions) {
    assert.deepEqual(options, chatOptions[0], "chat generation options must match");
  }

  // vision: only react and wpf have it.
  assert.deepEqual(
    config.generationOptions.wpf.vision,
    config.generationOptions.react.vision,
  );
  // ambient: only react and wpf have it.
  assert.deepEqual(
    config.generationOptions.wpf.ambient,
    config.generationOptions.react.ambient,
  );
  // emotion: only react and wpf have it.
  assert.deepEqual(
    config.generationOptions.wpf.emotion,
    config.generationOptions.react.emotion,
  );
  // Discord voice uses the chat profile.
  assert.deepEqual(
    config.generationOptions.discord.voice,
    config.generationOptions.react.chat,
  );
});

test("ambient stays memory-silent wherever it exists, and Discord has no ambient channel", () => {
  for (const clientId of ["react", "wpf"]) {
    const policy = config.clientPolicies[clientId];
    assert.ok(policy.channels.includes("ambient"), `${clientId} has ambient`);
    assert.deepEqual(
      policy.channelOverrides?.ambient,
      { historyLimit: 0, memoryMode: "none" },
      `${clientId} ambient override`,
    );
  }

  assert.ok(!config.clientPolicies.discord.channels.includes("ambient"));
  assert.equal(config.clientPolicies.discord.channelOverrides, undefined);
});

test("security boundaries stay client-scoped", () => {
  // Discord remains the narrow client: one skill and the two read-only tools.
  assert.deepEqual(config.clientPolicies.discord.allowedSkillIds, ["general-assistant"]);
  assert.deepEqual(config.clientPolicies.discord.allowedToolIds, [
    "agent.get_status",
    "ollama.list_models",
  ]);
  assert.deepEqual(config.clientPolicies.discord.channels, ["chat", "voice"]);

  // Channels are transport capabilities and were not touched by the uniform plan.
  assert.deepEqual(config.clientPolicies.react.channels, ["chat", "vision", "ambient"]);
  assert.deepEqual(config.clientPolicies.wpf.channels, ["chat", "vision", "ambient"]);

  // The Web and WPF allowlists keep the skills and tools they had.
  for (const clientId of ["react", "wpf"]) {
    assert.ok(
      config.clientPolicies[clientId].allowedSkillIds.includes("arcanatex-project-documents"),
      `${clientId} keeps the arcanaTeX skill`,
    );
    assert.ok(
      config.clientPolicies[clientId].allowedToolIds.includes("memory.propose_write"),
      `${clientId} keeps the memory tools`,
    );
  }
});

test("the shipped config still resolves and validates", () => {
  assert.doesNotThrow(() => validateAgentConfig(config));
});
