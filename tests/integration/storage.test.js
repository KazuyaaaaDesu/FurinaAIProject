import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const STORAGE_SERVER = path.join(ROOT, "services", "storage", "server.js");

async function startStorage(t) {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "lumi-storage-test-"));
  const child = spawn(process.execPath, [STORAGE_SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      LUMI_STORAGE_DATA_DIR: dataDirectory,
      LUMI_STORAGE_HOST: "127.0.0.1",
      LUMI_STORAGE_PORT: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  let errorOutput = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { errorOutput += chunk; });

  const baseUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Storage service startup timed out.")), 10_000);
    const inspect = () => {
      const match = output.match(/Fufuu storage server: http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    };
    child.stdout.on("data", inspect);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Storage server exited (${code}): ${errorOutput}`));
    });
    inspect();
  });

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
    }
    await rm(dataDirectory, { recursive: true, force: true });
  });

  return { baseUrl, dataDirectory };
}

test("migrated storage API persists only inside its isolated configured directory", async (t) => {
  const { baseUrl, dataDirectory } = await startStorage(t);
  const initial = await fetch(`${baseUrl}/api/conversations`);
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), { version: 1, conversations: [] });

  const store = {
    version: 1,
    conversations: [{
      id: "integration-test",
      title: "Test conversation",
      messages: [{ role: "user", content: "isolated" }],
      updatedAt: new Date().toISOString(),
    }],
  };
  const saved = await fetch(`${baseUrl}/api/conversations`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(store),
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(await (await fetch(`${baseUrl}/api/conversations`)).json(), store);

  const memoryStore = {
    version: 1,
    memories: [{
      id: "isolated-memory",
      content: "temporary integration test",
      createdAt: new Date().toISOString(),
    }],
  };
  const memorySave = await fetch(`${baseUrl}/api/memories`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(memoryStore),
  });
  assert.equal(memorySave.status, 200);
  assert.deepEqual(await (await fetch(`${baseUrl}/api/memories`)).json(), memoryStore);

  assert.ok(path.isAbsolute(dataDirectory));
  assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200);
});

test("targeted conversation operations preserve legacy records and isolate mutations", async (t) => {
  const { baseUrl } = await startStorage(t);
  const endpoint = `${baseUrl}/api/conversations`;
  const legacy = {
    id: "sakura-main",
    title: "Lumi",
    messages: [{ role: "user", content: "Legacy transcript" }],
    updatedAt: "2025-01-01T00:00:00.000Z",
  };
  const legacyWrite = await fetch(endpoint, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ version: 1, conversations: [legacy] }),
  });
  assert.equal(legacyWrite.status, 200);

  const memories = {
    version: 1,
    memories: [{
      id: "persistent-memory",
      content: "must remain independent of conversations",
      createdAt: "2025-01-01T00:00:00.000Z",
    }],
  };
  assert.equal((await fetch(`${baseUrl}/api/memories`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(memories),
  })).status, 200);

  const oldResponse = await fetch(`${endpoint}/sakura-main`);
  assert.equal(oldResponse.status, 200);
  const oldRecord = (await oldResponse.json()).conversation;
  assert.equal(oldRecord.revision, 0);
  assert.equal(Object.hasOwn(oldRecord, "createdAt"), false);
  assert.equal(Object.hasOwn(oldRecord, "mood"), false);

  async function create(id, title, mood, content) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id,
        title,
        messages: [{ role: "user", content }],
        mood,
      }),
    });
    assert.equal(response.status, 201);
    return (await response.json()).conversation;
  }

  const first = await create("chat-a", "First chat", "happy", "first transcript");
  const second = await create("chat-b", "Second chat", "shy", "second transcript");
  assert.equal(first.revision, 1);
  assert.equal(second.revision, 1);

  const listed = await (await fetch(endpoint)).json();
  assert.deepEqual(
    listed.conversations.map(({ id }) => id),
    ["sakura-main", "chat-a", "chat-b"],
  );

  const unsafeReplacement = await fetch(endpoint, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ version: 1, conversations: [] }),
  });
  assert.equal(unsafeReplacement.status, 409);

  const restored = (await (await fetch(`${endpoint}/chat-a`)).json()).conversation;
  assert.deepEqual(restored.messages, [{ role: "user", content: "first transcript" }]);
  assert.equal(restored.mood, "happy");

  const rename = await fetch(`${endpoint}/chat-a`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expectedRevision: restored.revision, title: "Renamed" }),
  });
  assert.equal(rename.status, 200);
  const renamed = (await rename.json()).conversation;
  assert.equal(renamed.title, "Renamed");
  assert.equal((await (await fetch(`${endpoint}/chat-b`)).json()).conversation.title, "Second chat");

  const updateBody = (content) => ({
    expectedRevision: renamed.revision,
    messages: [{ role: "assistant", content }],
    mood: "surprised",
    manualSkillId: "image-review",
  });
  const concurrent = await Promise.all([
    fetch(`${endpoint}/chat-a`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(updateBody("winner one")),
    }),
    fetch(`${endpoint}/chat-a`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(updateBody("winner two")),
    }),
  ]);
  assert.deepEqual(concurrent.map((response) => response.status).sort(), [200, 409]);
  const afterConcurrent = (await (await fetch(`${endpoint}/chat-a`)).json()).conversation;
  assert.match(afterConcurrent.messages[0].content, /^winner/);
  assert.equal(afterConcurrent.mood, "surprised");
  assert.equal(afterConcurrent.manualSkillId, "image-review");
  assert.equal(
    (await (await fetch(`${endpoint}/chat-b`)).json()).conversation.manualSkillId,
    undefined,
  );

  const clear = await fetch(`${endpoint}/chat-a/clear`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expectedRevision: afterConcurrent.revision }),
  });
  assert.equal(clear.status, 200);
  const cleared = (await clear.json()).conversation;
  assert.deepEqual(cleared.messages, []);
  assert.equal(cleared.mood, "neutral");
  assert.equal(cleared.summary, null);
  assert.equal(cleared.manualSkillId, "image-review");
  assert.deepEqual(
    (await (await fetch(`${endpoint}/chat-b`)).json()).conversation.messages,
    [{ role: "user", content: "second transcript" }],
  );

  const staleDelete = await fetch(`${endpoint}/chat-a`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expectedRevision: afterConcurrent.revision }),
  });
  assert.equal(staleDelete.status, 409);

  const deleted = await fetch(`${endpoint}/chat-a`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expectedRevision: cleared.revision }),
  });
  assert.equal(deleted.status, 200);
  assert.equal((await fetch(`${endpoint}/chat-a`)).status, 404);
  assert.equal((await (await fetch(`${endpoint}/sakura-main`)).json()).conversation.title, "Lumi");
  assert.deepEqual(await (await fetch(`${baseUrl}/api/memories`)).json(), memories);
});
