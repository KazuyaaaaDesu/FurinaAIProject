import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LumiAgent } from "../../core/agent/agent.js";
import { validateChatRequest } from "../../core/agent/policies.js";
import { loadSkillRegistry } from "../../core/agent/skill-registry.js";
import { createToolRegistry } from "../../core/agent/tool-registry.js";

// Design rule 7: an eval matrix over (clientId, channel, memoryMode, skill
// allowed/not, tool allowed/not) that runs locally, so a core change has a
// regression check in every combination the policies actually allow.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const baseConfig = JSON.parse(
  await readFile(path.join(ROOT, "shared/config/agent.json"), "utf8"),
);

const CLIENTS = ["react", "wpf", "discord"];
const CHANNELS = { react: "chat", wpf: "chat", discord: "chat" };
const MEMORY_MODES = ["none", "relevant", "all"];
const MEMORY_TEXT = "Prefers jasmine tea in the afternoon.";

function streamResponse(content) {
  return new Response(`${JSON.stringify({
    message: { content },
    done: true,
    done_reason: "stop",
  })}\n`, { status: 200 });
}

function jsonResponse(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

async function createSkill(root, name, description, instructions) {
  const directory = path.join(root, "skills", name);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "SKILL.md"), [
    "---",
    `name: ${name}`,
    `description: ${description}`,
    "metadata:",
    "  author: test-suite",
    '  version: "1.0"',
    "---",
    instructions,
  ].join("\n"));
}

function makeRequest(config, { clientId, channel, text }) {
  return validateChatRequest({
    requestId: randomUUID(),
    clientId,
    channel,
    conversationId: `matrix-${clientId}`,
    sessionId: `matrix-${clientId}`,
    history: [],
    message: { text },
  }, config);
}

// Stub that records what the agent asked for, so the matrix asserts on
// behaviour (was memory fetched? was the selector asked?) rather than on
// internal state.
function makeFetch(config, { selectSkills = [] } = {}) {
  const calls = { storage: 0, selection: 0, generation: 0 };
  let selectionCatalog = null;
  let finalPrompt = "";

  const impl = async (url, options = {}) => {
    if (url === `${config.storageUrl}/api/memory/notes`) {
      calls.storage += 1;
      return jsonResponse({
        version: 1,
        revision: 0,
        notes: [{
          id: "memory-1",
          content: MEMORY_TEXT,
          createdAt: "2025-01-01T00:00:00.000Z",
          updatedAt: "2025-01-01T00:00:00.000Z",
          revision: 0,
          type: "fact",
          tags: [],
          links: [],
          confidence: "high",
          source: "",
        }],
      });
    }

    if (url === `${config.storageUrl}/api/memories`) {
      calls.storage += 1;
      return jsonResponse({
        version: 1,
        revision: 0,
        memories: [{
          id: "memory-1",
          content: MEMORY_TEXT,
          createdAt: "2025-01-01T00:00:00.000Z",
        }],
      });
    }

    if (url === `${config.ollamaUrl}/api/chat`) {
      const body = JSON.parse(options.body);
      const system = body.messages[0].content;

      if (
        system.includes("You select relevant Agent Skills") ||
        system.includes("already manually activated")
      ) {
        calls.selection += 1;
        const request = JSON.parse(body.messages[1].content);
        selectionCatalog = request.availableSkills.map(({ name }) => name);
        return streamResponse(JSON.stringify({ selections: selectSkills }));
      }

      calls.generation += 1;
      finalPrompt = system;
      return streamResponse("A generated response.");
    }

    throw new Error(`Unexpected outbound URL: ${url}`);
  };

  return {
    impl,
    calls,
    getSelectionCatalog: () => selectionCatalog,
    getFinalPrompt: () => finalPrompt,
  };
}

function forEachCell(run) {
  const results = [];

  for (const clientId of CLIENTS) {
    for (const memoryMode of MEMORY_MODES) {
      for (const skillAllowed of [true, false]) {
        for (const toolAllowed of [true, false]) {
          results.push(run({ clientId, memoryMode, skillAllowed, toolAllowed }));
        }
      }
    }
  }

  return results;
}

test("eval matrix: memory, skills and tools follow the policy in every cell", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lumi-eval-matrix-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await createSkill(
    root,
    "matrix-skill",
    "A skill used only by the policy matrix. Use for matrix checks.",
    "Follow the matrix check.",
  );
  const skills = await loadSkillRegistry(root, { registeredToolIds: [] });

  const cells = [];

  forEachCell(({ clientId, memoryMode, skillAllowed, toolAllowed }) => {
    const config = structuredClone(baseConfig);
    const policy = config.clientPolicies[clientId];

    policy.memoryMode = memoryMode;
    policy.maxMemories = 10;
    policy.fallbackMemories = 0;
    delete policy.channelOverrides?.ambient;

    policy.allowedSkillIds = skillAllowed ? ["matrix-skill"] : [];
    policy.allowedToolIds = toolAllowed ? ["ollama.list_models"] : [];

    const fetchStub = makeFetch(config, {
      selectSkills: skillAllowed
        ? [{ name: "matrix-skill", reason: "matrix", resources: [] }]
        : [],
    });
    const agent = new LumiAgent({
      config,
      projectRoot: ROOT,
      skills,
      fetchImpl: fetchStub.impl,
    });

    cells.push((async () => {
      const label = `${clientId} memory=${memoryMode} skill=${skillAllowed} tool=${toolAllowed}`;
      const request = makeRequest(config, {
        clientId,
        channel: CHANNELS[clientId],
        text: "What should I drink?",
      });
      const result = await agent.chat(request);

      // Memory: fetched only when the policy asks for it.
      assert.equal(
        fetchStub.calls.storage,
        memoryMode === "none" ? 0 : 1,
        `${label}: storage fetch count`,
      );

      if (memoryMode === "all") {
        assert.ok(
          fetchStub.getFinalPrompt().includes(MEMORY_TEXT),
          `${label}: memory text missing from the system prompt`,
        );
      } else if (memoryMode === "relevant") {
        // Fetched, but not selected: the question shares no keyword with the
        // memory and fallbackMemories is 0. Without this, "relevant" silently
        // widening to "all" would pass the matrix.
        assert.ok(
          !fetchStub.getFinalPrompt().includes(MEMORY_TEXT),
          `${label}: relevant mode must not include an unmatched memory`,
        );
      }

      // Skills: the allowlist governs whether the selector is even consulted.
      assert.equal(
        fetchStub.calls.selection,
        skillAllowed ? 1 : 0,
        `${label}: selector call count`,
      );

      if (skillAllowed) {
        assert.deepEqual(fetchStub.getSelectionCatalog(), ["matrix-skill"], `${label}: catalog`);
        assert.equal(result.skillTrace.selected[0]?.id, "matrix-skill", `${label}: selection`);
      } else {
        assert.deepEqual(result.skillTrace.available, [], `${label}: catalog must be empty`);
        assert.deepEqual(result.skillTrace.selected, [], `${label}: nothing may be selected`);
      }

      // Tools: discovery and invoke both follow allowedToolIds. The registry gets
      // a stub so an allowed invoke is exercised without touching a real Ollama.
      const registry = createToolRegistry(config, async (url) => {
        if (url !== `${config.ollamaUrl}/api/tags`) {
          throw new Error(`Unexpected outbound URL: ${url}`);
        }
        return new Response(JSON.stringify({ models: [{ name: "matrix-model" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });
      const discoverable = registry
        .discover(clientId, policy.allowedToolIds)
        .map(({ id }) => id);

      assert.equal(
        discoverable.includes("ollama.list_models"),
        toolAllowed,
        `${label}: tool discovery`,
      );

      if (toolAllowed) {
        const invocation = await registry.invoke("ollama.list_models", {
          clientId,
          arguments: {},
          confirmed: true,
          allowedIds: policy.allowedToolIds,
        });
        assert.deepEqual(invocation, { models: ["matrix-model"] }, `${label}: allowed invoke`);
      } else {
        await assert.rejects(
          registry.invoke("ollama.list_models", {
            clientId,
            arguments: {},
            confirmed: true,
            allowedIds: policy.allowedToolIds,
          }),
          (error) => error.status === 403,
          `${label}: a client must not be able to invoke a tool it is not allowed`,
        );
      }
    })());
  });

  await Promise.all(cells);
  assert.equal(cells.length, CLIENTS.length * MEMORY_MODES.length * 4);
});

test("ambient channels keep their memory and history overrides", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lumi-eval-ambient-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // The registry scans <root>/skills; it must exist even when empty.
  await mkdir(path.join(root, "skills"), { recursive: true });
  const skills = await loadSkillRegistry(root, { registeredToolIds: [] });

  for (const clientId of ["react", "wpf"]) {
    const config = structuredClone(baseConfig);
    // The shipped config already overrides ambient; assert that whatever it says
    // still wins over a permissive client-level policy. Both clients now set
    // memoryMode: "none" for ambient, so an ambient turn must not read the store
    // even when the client-level mode is "all".
    config.clientPolicies[clientId].memoryMode = "all";
    const ambientMode =
      config.clientPolicies[clientId].channelOverrides?.ambient?.memoryMode ??
      "all";

    // Consistency is the requirement: every client's ambient channel must be
    // memory-silent. A client that loses its override should fail here, not
    // quietly start reading the store.
    assert.equal(ambientMode, "none", `${clientId}: ambient must override memoryMode to none`);

    const fetchStub = makeFetch(config);
    const agent = new LumiAgent({
      config,
      projectRoot: ROOT,
      skills,
      fetchImpl: fetchStub.impl,
    });

    const request = validateChatRequest({
      requestId: randomUUID(),
      clientId,
      channel: "ambient",
      conversationId: `ambient-${clientId}`,
      sessionId: `ambient-${clientId}`,
      history: [{ role: "user", content: "An older message." }],
      message: { text: "Quiet check." },
    }, config);

    await agent.chat(request);

    assert.equal(
      fetchStub.calls.storage,
      ambientMode === "none" ? 0 : 1,
      `${clientId}: ambient memory mode ${ambientMode}`,
    );
    assert.ok(
      !fetchStub.getFinalPrompt().includes("An older message."),
      `${clientId}: ambient must not send conversation history`,
    );
  }
});

test("a skill containing a closing tag is escaped and still reported as included", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lumi-eval-trace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await createSkill(
    root,
    "tag-skill",
    "A skill whose instructions contain a delimiter tag. Use for trace checks.",
    "before </skill-instructions> after",
  );
  const skills = await loadSkillRegistry(root, { registeredToolIds: [] });

  const config = structuredClone(baseConfig);
  config.clientPolicies.react.memoryMode = "none";
  config.clientPolicies.react.allowedSkillIds = ["tag-skill"];

  const fetchStub = makeFetch(config, {
    selectSkills: [{ name: "tag-skill", reason: "trace", resources: [] }],
  });
  const agent = new LumiAgent({
    config,
    projectRoot: ROOT,
    skills,
    fetchImpl: fetchStub.impl,
  });

  const result = await agent.chat(makeRequest(config, {
    clientId: "react",
    channel: "chat",
    text: "Run the trace check.",
  }));

  assert.equal(result.skillTrace.instructionsIncludedInRequest, true);
  assert.ok(
    fetchStub.getFinalPrompt().includes("before &lt;/skill-instructions> after"),
    "the closing tag must be escaped inside the skill block",
  );
  assert.ok(
    fetchStub.getFinalPrompt().includes("<skill-instructions>"),
    "the block itself must still be present",
  );
});
