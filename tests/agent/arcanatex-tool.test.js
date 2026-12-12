import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createToolRegistry } from "../../core/agent/tool-registry.js";
import { loadSkillRegistry } from "../../core/agent/skill-registry.js";
import { validateAgentConfig } from "../../core/agent/upstream-config.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const baseConfig = JSON.parse(
  await readFile(path.join(ROOT, "shared/config/agent.json"), "utf8"),
);

const TOOL_ID = "arcanatex.compile_check";
const SKILL_ID = "arcanatex-project-documents";

function configFor(overrides = {}) {
  return structuredClone({ ...baseConfig, ...overrides });
}

function compileResponse(payload = { status: "ok", engine: "tectonic", diagnostics: [] }) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function stubFetch(handler) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url, body: options.body ? JSON.parse(options.body) : null, signal: options.signal });
    return handler({ url, options });
  };
  return { impl, calls };
}

test("the arcanaTeX tool is discoverable for react and wpf only", () => {
  const config = configFor();
  const registry = createToolRegistry(config);

  for (const clientId of ["react", "wpf"]) {
    const ids = registry.discover(clientId, config.clientPolicies[clientId].allowedToolIds).map(({ id }) => id);
    assert.ok(ids.includes(TOOL_ID), `${clientId} should discover the tool`);
  }

  const discord = registry.discover("discord", config.clientPolicies.discord.allowedToolIds);
  assert.ok(!discord.some(({ id }) => id === TOOL_ID), "discord must not discover the tool");
});

test("the skill is discovered only where the allowlist includes it, and only when its tool is registered", async () => {
  const withTool = await loadSkillRegistry(ROOT, {
    registeredToolIds: [TOOL_ID, "agent.get_status", "ollama.list_models"],
  });

  const reactSkills = withTool.listFor("react", baseConfig.clientPolicies.react.allowedSkillIds).map(({ id }) => id);
  const discordSkills = withTool.listFor("discord", baseConfig.clientPolicies.discord.allowedSkillIds).map(({ id }) => id);

  assert.ok(reactSkills.includes(SKILL_ID), "react should see the skill");
  assert.ok(!discordSkills.includes(SKILL_ID), "discord must not see the skill");

  // Loading without the tool is a hard failure, not a silent skip: the skill
  // declares a dependency the server cannot satisfy.
  await assert.rejects(
    loadSkillRegistry(ROOT, { registeredToolIds: [] }),
    /unregistered tool|references an unregistered/i,
  );
});

test("invoking without explicit confirmation is refused", async () => {
  const config = configFor();
  const registry = createToolRegistry(config, stubFetch(() => compileResponse()).impl);

  await assert.rejects(
    registry.invoke(TOOL_ID, {
      clientId: "react",
      arguments: { source: "# Title" },
      confirmed: false,
      allowedIds: config.clientPolicies.react.allowedToolIds,
    }),
    (error) => error.status === 403 && error.code === "TOOL_CONFIRMATION_REQUIRED",
  );
});

test("discord cannot invoke the tool even when confirmed", async () => {
  const config = configFor();
  const registry = createToolRegistry(config, stubFetch(() => compileResponse()).impl);

  await assert.rejects(
    registry.invoke(TOOL_ID, {
      clientId: "discord",
      arguments: { source: "# Title" },
      confirmed: true,
      allowedIds: config.clientPolicies.discord.allowedToolIds,
    }),
    (error) => error.status === 403 && error.code === "TOOL_FORBIDDEN",
  );
});

test("oversized source, bad titles and unconfigured or escaping paths are refused", async (t) => {
  const allowedRoot = await mkdtemp(path.join(os.tmpdir(), "arcanatex-root-"));
  const otherRoot = await mkdtemp(path.join(os.tmpdir(), "arcanatex-other-"));
  t.after(() => Promise.all([
    rm(allowedRoot, { recursive: true, force: true }),
    rm(otherRoot, { recursive: true, force: true }),
  ]));

  const config = configFor({ arcanatexProjectRoots: [allowedRoot] });
  const { impl, calls } = stubFetch(() => compileResponse());
  const registry = createToolRegistry(config, impl);
  const allowedIds = config.clientPolicies.react.allowedToolIds;

  const invoke = (args) => registry.invoke(TOOL_ID, {
    clientId: "react",
    arguments: args,
    confirmed: true,
    allowedIds,
  });

  await assert.rejects(invoke({ source: "x".repeat(100_001) }), (error) => error.status === 400);
  await assert.rejects(invoke({ source: "text", title: "a/b" }), (error) => error.status === 400);
  await assert.rejects(
    invoke({ source: "text", projectPath: path.join(otherRoot, "..", path.basename(otherRoot)) }),
    (error) => error.status === 400,
  );
  await assert.rejects(
    invoke({ source: "text", projectPath: path.join(allowedRoot, "missing.md") }),
    (error) => error.status === 400,
  );

  // A path inside the configured root is forwarded as the resolved real path.
  const inside = await invoke({ source: "text", projectPath: allowedRoot });
  assert.equal(inside.status, "ok");
  assert.equal(calls.at(-1).body.projectPath, allowedRoot);

  const disabled = createToolRegistry(configFor({ arcanatexProjectRoots: [] }), impl);
  await assert.rejects(
    disabled.invoke(TOOL_ID, {
      clientId: "react",
      arguments: { source: "text", projectPath: allowedRoot },
      confirmed: true,
      allowedIds,
    }),
    (error) => error.status === 400,
  );
});

test("an off-loopback arcanaTeX URL is rejected at startup", () => {
  assert.throws(
    () => validateAgentConfig(configFor({ arcanatexUrl: "http://arcanatex.example.com:3001" })),
    (error) => error.code === "CONFIG_URL_HOST_NOT_ALLOWED",
  );
});

test("a compile result is bounded and diagnostics are trimmed", async () => {
  const config = configFor();
  // ~26 KiB of diagnostics: inside the 64 KiB read cap, far above the 8 KiB
  // output budget, so the trimming path is what must hold.
  const diagnostics = Array.from({ length: 120 }, (_, index) => ({
    severity: "warning",
    message: `${"m".repeat(200)}-${index}`,
  }));
  const recording = stubFetch(() => compileResponse({ status: "ok", engine: "tectonic", diagnostics }));
  const toolRegistry = createToolRegistry(config, recording.impl);

  const result = await toolRegistry.invoke(TOOL_ID, {
    clientId: "wpf",
    arguments: { source: "# Hello" },
    confirmed: true,
    allowedIds: config.clientPolicies.wpf.allowedToolIds,
  });

  assert.equal(result.status, "ok");
  // The count cap is 50, but the byte budget binds first for long messages.
  assert.ok(result.diagnostics.length > 0 && result.diagnostics.length <= 50);
  assert.ok(result.diagnostics.every(({ message }) => message.length <= 500));
  assert.equal(recording.calls[0].url, `${config.arcanatexUrl}/api/compile`);
  assert.equal(recording.calls[0].body.source, "# Hello");
  // The registry's own output cap is still the outer bound.
  assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= 8192);
});

test("upstream failures and oversized bodies surface as tool errors", async () => {
  const config = configFor();

  const failing = createToolRegistry(config, async () => new Response("nope", { status: 500 }));
  await assert.rejects(
    failing.invoke(TOOL_ID, {
      clientId: "react",
      arguments: { source: "text" },
      confirmed: true,
      allowedIds: config.clientPolicies.react.allowedToolIds,
    }),
    (error) => error.status === 502 && error.code === "ARCANATEX_UPSTREAM_ERROR",
  );

  // Above the 64 KiB read cap: refused, not trimmed. (A verbose result under the
  // cap is trimmed instead - covered by the diagnostics test.)
  const hugeBody = JSON.stringify({
    status: "ok",
    engine: "tectonic",
    diagnostics: [{ severity: "info", message: "x".repeat(70_000) }],
  });
  const huge = createToolRegistry(config, async () => new Response(hugeBody, {
    status: 200,
    headers: { "Content-Type": "application/json" },
  }));
  await assert.rejects(
    huge.invoke(TOOL_ID, {
      clientId: "react",
      arguments: { source: "text" },
      confirmed: true,
      allowedIds: config.clientPolicies.react.allowedToolIds,
    }),
    (error) => error.status === 502,
  );
});
