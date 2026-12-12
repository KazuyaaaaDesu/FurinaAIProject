import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LumiAgent } from "../../core/agent/agent.js";
import { AgentError, validateChatRequest } from "../../core/agent/policies.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const config = JSON.parse(await readFile(path.join(ROOT, "shared/config/agent.json"), "utf8"));
const skills = { activeFor: () => [] };

function request(clientId) {
  return validateChatRequest({
    requestId: "4b9d1804-62aa-4ca5-a070-9e7d47977bc6",
    clientId,
    channel: "chat",
    sessionId: `${clientId}-memory-test`,
    history: [],
    message: { text: "Hello." },
  }, config);
}

function ollamaResponse() {
  return new Response(`${JSON.stringify({
    message: { content: "A local reply." },
    done: true,
    done_reason: "stop",
  })}\n`, { status: 200 });
}

test("every client fails visibly when the memory service is unavailable", async () => {
  for (const clientId of ["react", "wpf", "discord"]) {
    let ollamaCalled = false;
    const agent = new LumiAgent({
      config,
      projectRoot: ROOT,
      skills,
      fetchImpl: async (url) => {
        if (url === `${config.storageUrl}/api/memory/notes`) {
          return new Response("unavailable", { status: 503 });
        }
        if (url === `${config.ollamaUrl}/api/chat`) {
          ollamaCalled = true;
          return ollamaResponse();
        }
        throw new Error(`Unexpected outbound URL: ${url}`);
      },
    });

    await assert.rejects(
      agent.chat(request(clientId)),
      (error) => error instanceof AgentError && error.code === "MEMORY_UNAVAILABLE",
      `${clientId} must fail instead of answering without memory`,
    );
    assert.equal(ollamaCalled, false, `${clientId} must not call the model`);
  }
});

test("Discord reads the shared vault like every other client", async () => {
  const calls = [];
  const agent = new LumiAgent({
    config,
    projectRoot: ROOT,
    skills,
    fetchImpl: async (url) => {
      calls.push(url);
      if (url === `${config.storageUrl}/api/memory/notes`) {
        return new Response(JSON.stringify({
          version: 1,
          revision: 0,
          notes: [{
            id: "tea",
            content: "Prefers jasmine tea.",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            revision: 0,
            type: "fact",
            tags: ["tea"],
            links: [],
            confidence: "high",
            source: "",
          }],
        }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === `${config.ollamaUrl}/api/chat`) return ollamaResponse();
      throw new Error(`Unexpected outbound URL: ${url}`);
    },
  });

  const result = await agent.chat(request("discord"));
  assert.equal(result.message.content, "A local reply.");
  assert.deepEqual(calls, [
    `${config.storageUrl}/api/memory/notes`,
    `${config.ollamaUrl}/api/chat`,
  ]);
});
