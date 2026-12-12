import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LumiAgent } from "../../core/agent/agent.js";
import { validateChatRequest } from "../../core/agent/policies.js";
import { createToolRegistry } from "../../core/agent/tool-registry.js";
import { loadSkillRegistry } from "../../core/agent/skill-registry.js";
import {
  normalizeVaultNote,
  selectVaultNotes,
} from "../../core/agent/memory-vault.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const baseConfig = JSON.parse(
  await readFile(path.join(ROOT, "shared/config/agent.json"), "utf8"),
);

const NOTE = {
  id: "tea",
  content: "Prefers jasmine tea in the afternoon.",
  createdAt: "2025-01-01T00:00:00.000Z",
  updatedAt: "2025-01-02T00:00:00.000Z",
  revision: 3,
  type: "fact",
  tags: ["drink"],
  links: [],
  confidence: "high",
  source: "conversation",
};

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function streamResponse(content) {
  return new Response(`${JSON.stringify({
    message: { content },
    done: true,
    done_reason: "stop",
  })}\n`, { status: 200 });
}

async function setupAgent(t, fetchImpl) {
  const config = structuredClone(baseConfig);
  const skills = await loadSkillRegistry(ROOT, {
    registeredToolIds: createToolRegistry(config).registeredIds(),
  });
  const agent = new LumiAgent({ config, projectRoot: ROOT, skills, fetchImpl });
  return { config, agent };
}

function makeRequest(config, clientId, text, sessionId = "vault-session") {
  return validateChatRequest({
    requestId: crypto.randomUUID(),
    clientId,
    channel: "chat",
    conversationId: sessionId,
    sessionId,
    history: [],
    message: { text },
  }, config);
}

function vaultFetch({ notes = [NOTE], onPost } = {}) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url, method: options.method ?? "GET", body: options.body });

    if (url === `${baseConfig.storageUrl}/api/memory/notes` && (options.method ?? "GET") === "GET") {
      return json({ version: 1, revision: 4, notes });
    }
    if (url === `${baseConfig.storageUrl}/api/memory/notes` && options.method === "POST") {
      return onPost ? onPost(JSON.parse(options.body)) : json({ status: "created", revision: 5, note: { ...NOTE, id: "new-note" } }, 201);
    }
    if (url.startsWith(`${baseConfig.storageUrl}/api/memory/search`)) {
      return json({
        revision: 4,
        results: [{
          id: "tea", score: 3, type: "fact", confidence: "high",
          tags: ["drink"], snippet: "Prefers jasmine tea.",
        }],
      });
    }
    if (url.startsWith(`${baseConfig.storageUrl}/api/memory/notes/`)) {
      if (url.endsWith("/missing")) return json({ error: "Note not found.", code: "NOTE_NOT_FOUND" }, 404);
      return json({ revision: 4, note: { ...NOTE, id: decodeURIComponent(url.split("/").pop()) } });
    }
    if (url === `${baseConfig.storageUrl}/api/memory/maintenance`) {
      return json({
        revision: 4,
        report: {
          noteCount: 1, ok: true, brokenLinks: [], orphans: ["tea"],
          duplicates: [], stale: [{ id: "tea", confidence: "low" }],
        },
      });
    }
    if (url === `${baseConfig.ollamaUrl}/api/chat`) {
      const body = JSON.parse(options.body);
      const system = body.messages[0].content;
      if (system.includes("You select relevant Agent Skills") || system.includes("already manually activated")) {
        return streamResponse(JSON.stringify({ selections: [] }));
      }
      return streamResponse("A local reply.");
    }
    throw new Error(`Unexpected outbound URL: ${url}`);
  };
  return { impl, calls };
}

test("the vault path loads notes instead of the legacy store", async (t) => {
  const { impl, calls } = vaultFetch();
  const { config, agent } = await setupAgent(t, impl);
  config.clientPolicies.react.memoryMode = "all";

  const result = await agent.chat(makeRequest(config, "react", "What should I drink?"));

  assert.equal(result.message.content, "A local reply.");
  assert.ok(
    calls.some((call) => call.url === `${baseConfig.storageUrl}/api/memory/notes`),
    "the vault route must be used",
  );
  assert.ok(
    !calls.some((call) => call.url === `${baseConfig.storageUrl}/api/memories`),
    "the legacy route must not be read when the vault is enabled",
  );
});

test("a low-confidence note is marked unverified in the prompt", async (t) => {
  let finalPrompt = "";
  const notes = [{ ...NOTE, confidence: "low", type: "lesson" }];
  const { impl } = vaultFetch({ notes });
  const wrapped = async (url, options) => {
    const response = await impl(url, options);
    if (url === `${baseConfig.ollamaUrl}/api/chat`) {
      const body = JSON.parse(options.body);
      const system = body.messages[0].content;
      if (!system.includes("You select relevant Agent Skills") && !system.includes("already manually activated")) {
        finalPrompt = system;
      }
    }
    return response;
  };
  const { config, agent } = await setupAgent(t, wrapped);
  config.clientPolicies.react.memoryMode = "all";

  await agent.chat(makeRequest(config, "react", "Any notes?"));

  assert.match(finalPrompt, /\[lesson; low; unverified\]/);
  assert.match(finalPrompt, /<memory-entry>/);
  assert.match(finalPrompt, /Prefers jasmine tea in the afternoon\./);
});

test("relevant mode ranks a tag match and falls back only when nothing matches", () => {
  const notes = [
    { ...NOTE, id: "a", tags: [], content: "Tea is mentioned." },
    { ...NOTE, id: "b", tags: ["tea"], content: "Unrelated." },
    { ...NOTE, id: "c", tags: [], content: "Nothing shared." },
  ];
  const policy = { maxMemories: 5, fallbackMemories: 0 };

  const ranked = selectVaultNotes(notes, "relevant", [], "tea", policy);
  assert.deepEqual(ranked.map((note) => note.id), ["b", "a"]);

  const fallback = selectVaultNotes(notes, "relevant", [], "zzz", policy);
  assert.deepEqual(fallback, []);

  const withFallback = selectVaultNotes(notes, "relevant", [], "zzz", { maxMemories: 5, fallbackMemories: 2 });
  assert.equal(withFallback.length, 2);
});

test("vault notes with bad shapes are dropped, never rendered", () => {
  assert.equal(normalizeVaultNote({ id: "", content: "x" }), null);
  assert.equal(normalizeVaultNote({ id: "ok", content: "   " }), null);
  assert.equal(normalizeVaultNote({ id: "x".repeat(101), content: "x" }), null);

  const note = normalizeVaultNote({ id: "ok", content: "Text", type: 42, confidence: "??", tags: [1, " fine "] });
  assert.equal(note.type, "fact");
  assert.equal(note.confidence, "medium");
  assert.deepEqual(note.tags, [" fine "]);
});

test("memory tools are scoped to react and wpf and refuse Discord", () => {
  const config = structuredClone(baseConfig);
  const registry = createToolRegistry(config);
  const ids = registry.registeredIds();

  for (const id of ["memory.search", "memory.get", "memory.maintain", "memory.propose_write"]) {
    assert.ok(ids.includes(id), `${id} must be registered`);
    const react = registry.discover("react", config.clientPolicies.react.allowedToolIds).map((tool) => tool.id);
    assert.ok(react.includes(id), `react should discover ${id}`);
    const discord = registry.discover("discord", ["memory.search", "memory.get", "memory.maintain", "memory.propose_write"]);
    assert.deepEqual(discord, [], "discord must never discover memory tools");
  }
});

test("memory.search validates its arguments and shapes the result", async () => {
  const config = structuredClone(baseConfig);
  const { impl, calls } = vaultFetch();
  const registry = createToolRegistry(config, impl);
  const allowedIds = config.clientPolicies.react.allowedToolIds;

  await assert.rejects(
    registry.invoke("memory.search", { clientId: "react", arguments: { query: "" }, confirmed: true, allowedIds }),
    (error) => error.status === 400,
  );
  await assert.rejects(
    registry.invoke("memory.search", { clientId: "react", arguments: { query: "tea", limit: 99 }, confirmed: true, allowedIds }),
    (error) => error.status === 400,
  );
  await assert.rejects(
    registry.invoke("memory.search", { clientId: "react", arguments: { query: "tea", extra: 1 }, confirmed: true, allowedIds }),
    (error) => error.status === 400,
  );

  const result = await registry.invoke("memory.search", {
    clientId: "react",
    arguments: { query: "tea time", limit: 2 },
    confirmed: true,
    allowedIds,
  });

  assert.deepEqual(result.results.map((entry) => entry.id), ["tea"]);
  assert.equal(result.revision, 4);
  assert.match(calls.at(-1).url, /\/api\/memory\/search\?q=tea%20time&limit=2$/);
});

test("memory.get maps a missing note to 404 and rejects unsafe ids", async () => {
  const config = structuredClone(baseConfig);
  const { impl } = vaultFetch();
  const registry = createToolRegistry(config, impl);
  const allowedIds = config.clientPolicies.react.allowedToolIds;

  for (const id of ["", "../etc/passwd", "has space"]) {
    await assert.rejects(
      registry.invoke("memory.get", { clientId: "react", arguments: { id }, confirmed: true, allowedIds }),
      (error) => error.status === 400,
    );
  }

  await assert.rejects(
    registry.invoke("memory.get", { clientId: "react", arguments: { id: "missing" }, confirmed: true, allowedIds }),
    (error) => error.status === 404 && error.code === "NOTE_NOT_FOUND",
  );

  const found = await registry.invoke("memory.get", {
    clientId: "wpf",
    arguments: { id: "tea" },
    confirmed: true,
    allowedIds: config.clientPolicies.wpf.allowedToolIds,
  });
  assert.equal(found.note.id, "tea");
  assert.equal(found.note.revision, 3);
});

test("memory.maintain returns the bounded report", async () => {
  const config = structuredClone(baseConfig);
  const { impl } = vaultFetch();
  const registry = createToolRegistry(config, impl);

  const report = await registry.invoke("memory.maintain", {
    clientId: "react",
    arguments: {},
    confirmed: true,
    allowedIds: config.clientPolicies.react.allowedToolIds,
  });

  assert.equal(report.noteCount, 1);
  assert.deepEqual(report.orphans, ["tea"]);
  assert.deepEqual(report.stale, [{ id: "tea", confidence: "low" }]);
  assert.equal(report.ok, true);
});

test("memory.propose_write requires confirmation and writes with the store revision", async () => {
  const config = structuredClone(baseConfig);
  const posted = [];
  const { impl, calls } = vaultFetch({
    onPost: (body) => {
      posted.push(body);
      return json({ status: "created", revision: 5, note: { ...NOTE, id: "new-note" } }, 201);
    },
  });
  const registry = createToolRegistry(config, impl);
  const allowedIds = config.clientPolicies.react.allowedToolIds;

  await assert.rejects(
    registry.invoke("memory.propose_write", {
      clientId: "react",
      arguments: { content: "Remembers the blue teapot." },
      confirmed: false,
      allowedIds,
    }),
    (error) => error.status === 403 && error.code === "TOOL_CONFIRMATION_REQUIRED",
  );

  const result = await registry.invoke("memory.propose_write", {
    clientId: "react",
    arguments: { content: "Remembers the blue teapot.", type: "fact", tags: ["tea"], confidence: "medium" },
    confirmed: true,
    allowedIds,
  });

  assert.equal(result.status, "created");
  assert.equal(result.id, "new-note");
  assert.equal(result.revision, 5);
  // The write is a compare-and-swap against the revision it just read.
  assert.equal(posted.length, 1);
  assert.equal(posted[0].expectedRevision, 4);
  assert.equal(posted[0].note.content, "Remembers the blue teapot.");
  assert.deepEqual(posted[0].note.tags, ["tea"]);
  assert.ok(calls.some((call) => call.method === "GET" && call.url.endsWith("/api/memory/notes")));
});

test("a write conflict surfaces as 409 instead of overwriting", async () => {
  const config = structuredClone(baseConfig);
  const { impl } = vaultFetch({
    onPost: () => json({ error: "Memory store changed since it was read.", code: "MEMORY_REVISION_CONFLICT" }, 409),
  });
  const registry = createToolRegistry(config, impl);

  await assert.rejects(
    registry.invoke("memory.propose_write", {
      clientId: "wpf",
      arguments: { content: "A concurrent write." },
      confirmed: true,
      allowedIds: config.clientPolicies.wpf.allowedToolIds,
    }),
    (error) => error.status === 409 && error.code === "MEMORY_WRITE_CONFLICT",
  );
});

test("a malformed vault response fails the chat rather than inventing memories", async (t) => {
  const { impl } = vaultFetch();
  const broken = async (url, options) => {
    if (url === `${baseConfig.storageUrl}/api/memory/notes`) {
      return json({ version: 1, revision: 0, notes: "not-an-array" });
    }
    return impl(url, options);
  };
  const { config, agent } = await setupAgent(t, broken);

  await assert.rejects(
    agent.chat(makeRequest(config, "react", "Hello")),
    (error) => error.code === "MEMORY_UNAVAILABLE",
  );
});

test("a non-JSON vault body is MEMORY_UNAVAILABLE, not a generic upstream error", async (t) => {
  const { impl } = vaultFetch();
  const broken = async (url, options) => {
    if (url === `${baseConfig.storageUrl}/api/memory/notes`) {
      return new Response("not json at all", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return impl(url, options);
  };
  const { config, agent } = await setupAgent(t, broken);

  await assert.rejects(
    agent.chat(makeRequest(config, "react", "Hello")),
    (error) => error.status === 502 && error.code === "MEMORY_UNAVAILABLE",
  );
});
