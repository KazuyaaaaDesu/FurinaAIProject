import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildIndexText,
  maintenanceReport,
  normalizeStore,
  reconcileCompat,
  searchNotes,
  serializeStore,
} from "../../services/storage/memory-vault.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const STORAGE_SERVER = path.join(ROOT, "services", "storage", "server.js");

async function startStorage(t) {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "lumi-vault-test-"));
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

  return { baseUrl, dataDirectory, getErrorOutput: () => errorOutput };
}

async function call(baseUrl, route, { method = "GET", body } = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function seed(t, memoryStore) {
  const storage = await startStorage(t);
  await writeFile(
    path.join(storage.dataDirectory, "memory.json"),
    JSON.stringify(memoryStore, null, 2),
    "utf8",
  );
  return storage;
}

const LEGACY_ID = "30a8431f-709d-4209-9ed9-c01766d5fdd6";

test("a legacy memory file is served through both views unchanged", async (t) => {
  const memories = [{
    id: LEGACY_ID,
    content: "Fufuu is a Furina-inspired companion.",
    createdAt: "2026-10-14T08:31:38.946Z",
  }];
  const { baseUrl } = await seed(t, { version: 1, memories });

  const compat = await call(baseUrl, "/api/memories");
  assert.equal(compat.status, 200);
  assert.deepEqual(compat.body, { version: 1, revision: 0, memories });

  const list = await call(baseUrl, "/api/memory/notes");
  assert.equal(list.body.notes.length, 1);
  assert.equal(list.body.notes[0].id, LEGACY_ID);
  // Legacy entries get defaults, not errors.
  assert.equal(list.body.notes[0].type, "fact");
  assert.equal(list.body.notes[0].confidence, "medium");
  assert.deepEqual(list.body.notes[0].tags, []);

  const one = await call(baseUrl, `/api/memory/notes/${LEGACY_ID}`);
  assert.equal(one.status, 200);
  assert.equal(one.body.note.revision, 0);
  assert.equal(one.body.revision, 0);
});

test("creating a note requires the store revision and validates the payload", async (t) => {
  const { baseUrl } = await seed(t, { version: 1, memories: [] });

  const noRevision = await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: { note: { content: "A note." } },
  });
  assert.equal(noRevision.status, 400);
  assert.equal(noRevision.body.code, "MEMORY_REVISION_REQUIRED");

  const stale = await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: { expectedRevision: 3, note: { content: "A note." } },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "MEMORY_REVISION_CONFLICT");

  const created = await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: {
      expectedRevision: 0,
      note: {
        content: "Tectonic compiles without shell escape.",
        type: "lesson",
        tags: ["latex", "security"],
        confidence: "high",
      },
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.note.id, "tectonic-compiles-without-shell-escape");
  assert.equal(created.body.note.type, "lesson");
  assert.equal(created.body.note.revision, 0);
  assert.equal(created.body.revision, 1);

  const duplicate = await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: {
      expectedRevision: 1,
      note: { id: "tectonic-compiles-without-shell-escape", content: "Another." },
    },
  });
  assert.equal(duplicate.status, 400);
  assert.equal(duplicate.body.code, "NOTE_ID_CONFLICT");

  const badType = await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: { expectedRevision: 1, note: { content: "x", type: "rumour" } },
  });
  assert.equal(badType.status, 400);
  assert.equal(badType.body.code, "NOTE_TYPE_INVALID");

  const dangling = await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: { expectedRevision: 1, note: { content: "x", links: ["missing-note"] } },
  });
  assert.equal(dangling.status, 400);
  assert.equal(dangling.body.code, "NOTE_LINK_DANGLING");

  const unknownField = await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: { expectedRevision: 1, note: { content: "x", secret: "no" } },
  });
  assert.equal(unknownField.status, 400);
  assert.equal(unknownField.body.code, "NOTE_UNKNOWN_FIELD");

  const tooLong = await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: { expectedRevision: 1, note: { content: "x".repeat(1001) } },
  });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.code, "NOTE_CONTENT_INVALID");

  const badId = await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: { expectedRevision: 1, note: { id: "bad id", content: "x" } },
  });
  assert.equal(badId.status, 400);
  assert.equal(badId.body.code, "NOTE_ID_INVALID");
});

test("editing a note is compare-and-swap on the note revision and keeps omitted fields", async (t) => {
  const { baseUrl } = await seed(t, { version: 1, memories: [] });

  const created = await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: {
      expectedRevision: 0,
      note: { id: "tea", content: "Prefers jasmine tea.", tags: ["drink"], confidence: "high" },
    },
  });
  assert.equal(created.status, 201);

  const edited = await call(baseUrl, "/api/memory/notes/tea", {
    method: "PUT",
    body: { expectedRevision: 0, note: { content: "Prefers jasmine tea in the afternoon." } },
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.note.revision, 1);
  // Omitted metadata survives an edit that only changes content.
  assert.deepEqual(edited.body.note.tags, ["drink"]);
  assert.equal(edited.body.note.confidence, "high");

  const stale = await call(baseUrl, "/api/memory/notes/tea", {
    method: "PUT",
    body: { expectedRevision: 0, note: { content: "Overwrite attempt." } },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "NOTE_REVISION_CONFLICT");

  const missingRevision = await call(baseUrl, "/api/memory/notes/tea", {
    method: "PUT",
    body: { note: { content: "No revision." } },
  });
  assert.equal(missingRevision.status, 400);

  const unknown = await call(baseUrl, "/api/memory/notes/nope", {
    method: "PUT",
    body: { expectedRevision: 0, note: { content: "x" } },
  });
  assert.equal(unknown.status, 404);
});

test("deleting a note requires its revision and reports dangling links", async (t) => {
  const { baseUrl } = await seed(t, { version: 1, memories: [] });

  await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: { expectedRevision: 0, note: { id: "base", content: "The base note." } },
  });
  await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: { expectedRevision: 1, note: { id: "child", content: "Links to base.", links: ["base"] } },
  });

  const wrongRevision = await call(baseUrl, "/api/memory/notes/base?expectedRevision=9", {
    method: "DELETE",
  });
  assert.equal(wrongRevision.status, 409);

  const deleted = await call(baseUrl, "/api/memory/notes/base?expectedRevision=0", {
    method: "DELETE",
  });
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.body.danglingLinks, ["child"]);

  const gone = await call(baseUrl, "/api/memory/notes/base");
  assert.equal(gone.status, 404);

  const noRevision = await call(baseUrl, "/api/memory/notes/child", { method: "DELETE" });
  assert.equal(noRevision.status, 400);
  assert.equal(noRevision.body.code, "MEMORY_REVISION_REQUIRED");
});

test("the legacy write path reconciles into notes and preserves metadata", async (t) => {
  const { baseUrl } = await seed(t, { version: 1, memories: [] });

  await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: {
      expectedRevision: 0,
      note: { id: "kept", content: "Original.", type: "decision", tags: ["x"] },
    },
  });

  const saved = await call(baseUrl, "/api/memories", {
    method: "PUT",
    body: {
      version: 1,
      expectedRevision: 1,
      memories: [
        { id: "kept", content: "Edited from the legacy editor.", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "new-one", content: "Added from the legacy editor.", createdAt: "2026-01-02T00:00:00.000Z" },
      ],
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.revision, 2);

  const kept = await call(baseUrl, "/api/memory/notes/kept");
  assert.equal(kept.body.note.content, "Edited from the legacy editor.");
  // Metadata survives the legacy round trip; only content changed.
  assert.equal(kept.body.note.type, "decision");
  assert.deepEqual(kept.body.note.tags, ["x"]);
  assert.equal(kept.body.note.revision, 1);

  const added = await call(baseUrl, "/api/memory/notes/new-one");
  assert.equal(added.body.note.type, "fact");

  const removed = await call(baseUrl, "/api/memories", {
    method: "PUT",
    body: {
      version: 1,
      expectedRevision: 2,
      memories: [{ id: "kept", content: "Edited from the legacy editor.", createdAt: "2026-01-01T00:00:00.000Z" }],
    },
  });
  assert.equal(removed.status, 200);
  assert.equal((await call(baseUrl, "/api/memory/notes/new-one")).status, 404);

  const unsafe = await call(baseUrl, "/api/memories", {
    method: "PUT",
    body: {
      version: 1,
      expectedRevision: 3,
      memories: [{ id: "bad id", content: "x", createdAt: "2026-01-01T00:00:00.000Z" }],
    },
  });
  assert.equal(unsafe.status, 400);
  assert.equal(unsafe.body.code, "NOTE_ID_INVALID");
});

test("concurrent creates cannot share one store revision", async (t) => {
  const { baseUrl } = await seed(t, { version: 1, memories: [] });

  const results = await Promise.all([
    call(baseUrl, "/api/memory/notes", {
      method: "POST",
      body: { expectedRevision: 0, note: { content: "First concurrent note." } },
    }),
    call(baseUrl, "/api/memory/notes", {
      method: "POST",
      body: { expectedRevision: 0, note: { content: "Second concurrent note." } },
    }),
  ]);

  const statuses = results.map((result) => result.status).sort();
  assert.deepEqual(statuses, [201, 409]);

  const list = await call(baseUrl, "/api/memory/notes");
  assert.equal(list.body.notes.length, 1);
  assert.equal(list.body.revision, 1);
});

test("search ranks tags above content and respects the limit", async (t) => {
  const { baseUrl } = await seed(t, { version: 1, memories: [] });

  await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: { expectedRevision: 0, note: { id: "a", content: "Something about tea.", tags: ["drink"] } },
  });
  await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: { expectedRevision: 1, note: { id: "b", content: "Tea is mentioned here.", tags: [] } },
  });
  await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: { expectedRevision: 2, note: { id: "c", content: "Unrelated.", tags: ["tea"] } },
  });

  const found = await call(baseUrl, "/api/memory/search?q=tea&limit=3");
  assert.equal(found.status, 200);
  // Tag match (3) beats content match (2). Two content matches tie, and the tie
  // breaks on the most recently updated note, so "b" (written last) precedes "a".
  assert.deepEqual(found.body.results.map((result) => result.id), ["c", "b", "a"]);

  const limited = await call(baseUrl, "/api/memory/search?q=tea&limit=1");
  assert.equal(limited.body.results.length, 1);
  assert.equal(limited.body.results[0].id, "c");

  assert.equal((await call(baseUrl, "/api/memory/search?q=")).status, 400);
  assert.equal((await call(baseUrl, "/api/memory/search?q=tea&limit=0")).status, 400);
  assert.equal((await call(baseUrl, "/api/memory/search?q=tea&limit=51")).status, 400);
});

test("the index is generated from notes and written beside the store", async (t) => {
  const { baseUrl, dataDirectory } = await seed(t, { version: 1, memories: [] });

  await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: { expectedRevision: 0, note: { id: "indexed", content: "Appears in the index.", type: "procedure", tags: ["docs"] } },
  });

  const index = await call(baseUrl, "/api/memory/index");
  assert.equal(index.status, 200);
  assert.match(index.body.index, /- \[indexed\]\(\.\/indexed\.md\) \| procedure \| docs \| Appears in the index\./);

  const onDisk = await readFile(path.join(dataDirectory, "memory", "INDEX.md"), "utf8");
  assert.equal(onDisk, index.body.index);

  // Both shapes are written, so the file stays readable by older code.
  const store = JSON.parse(await readFile(path.join(dataDirectory, "memory.json"), "utf8"));
  assert.equal(store.notes.length, 1);
  assert.deepEqual(store.memories, [{
    id: "indexed",
    content: "Appears in the index.",
    createdAt: store.notes[0].createdAt,
  }]);
});

test("maintenance reports broken links, duplicates, orphans and stale notes", async (t) => {
  const store = {
    version: 1,
    revision: 4,
    notes: [
      {
        id: "a", content: "Repeated claim.", createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z", revision: 0,
        type: "fact", tags: [], links: ["ghost"], confidence: "medium", source: "",
      },
      {
        id: "b", content: "Repeated   claim.", createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z", revision: 0,
        type: "fact", tags: [], links: [], confidence: "low", source: "",
      },
    ],
  };
  const { baseUrl } = await seed(t, store);

  const report = await call(baseUrl, "/api/memory/maintenance");
  assert.equal(report.status, 200);
  assert.deepEqual(report.body.report.brokenLinks, [{ id: "a", link: "ghost" }]);
  assert.deepEqual(report.body.report.duplicates, [["a", "b"]]);
  assert.deepEqual(report.body.report.orphans, ["b"]);
  assert.deepEqual(report.body.report.stale.map((entry) => entry.id), ["a", "b"]);
  assert.equal(report.body.report.ok, false);
});

test("note ids cannot escape the store through the URL", async (t) => {
  const { baseUrl } = await seed(t, { version: 1, memories: [] });

  const traversal = await call(baseUrl, "/api/memory/notes/..%2Fetc%2Fpasswd");
  assert.ok([400, 404].includes(traversal.status), `unexpected status ${traversal.status}`);

  const withSlash = await call(baseUrl, "/api/memory/notes/foo/bar");
  assert.equal(withSlash.status, 404);
});

test("tags cannot forge index lines", async (t) => {
  const { baseUrl } = await seed(t, { version: 1, memories: [] });

  const rejected = await call(baseUrl, "/api/memory/notes", {
    method: "POST",
    body: { expectedRevision: 0, note: { content: "x", tags: ["x\n- evil"] } },
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, "NOTE_TAGS_INVALID");

  // A hand-edited store can bypass validation, so the index renderer must
  // sanitise too: exactly one bullet per note, ever.
  const seeded = await seed(t, {
    version: 1,
    revision: 2,
    notes: [{
      id: "safe",
      content: "One line only.",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 0,
      type: "fact",
      tags: ["x\n- [evil](./evil.md) | fact | x | injected"],
      links: [],
      confidence: "medium",
      source: "",
    }],
  });

  const index = await call(seeded.baseUrl, "/api/memory/index");
  const bullets = index.body.index.split("\n").filter((line) => line.startsWith("- "));
  // Exactly one bullet: the malicious tag is flattened into the note's own line
  // instead of becoming a line of its own.
  assert.equal(bullets.length, 1);
  assert.equal(bullets[0].split("\n").length, 1);
  assert.ok(!bullets[0].startsWith("- [evil]"));
  assert.ok(bullets[0].startsWith("- [safe]("));
});

test("the pure helpers keep their contracts", () => {
  const notes = normalizeStore({
    version: 1,
    revision: 2,
    memories: [{ id: "legacy", content: "Old entry.", createdAt: "2026-01-01T00:00:00.000Z" }],
  }).notes;
  assert.equal(notes.length, 1);

  const reconciled = reconcileCompat(notes, [
    { id: "legacy", content: "Old entry.", createdAt: "2026-01-01T00:00:00.000Z" },
    { id: "fresh", content: "New entry.", createdAt: "2026-02-01T00:00:00.000Z" },
  ]);
  assert.equal(reconciled.length, 2);
  assert.equal(reconciled[0].revision, 0, "unchanged content must not bump the revision");
  assert.equal(reconciled[1].type, "fact");

  const serialized = serializeStore({ version: 1, revision: 5, notes: reconciled });
  assert.deepEqual(serialized.memories, [
    { id: "legacy", content: "Old entry.", createdAt: "2026-01-01T00:00:00.000Z" },
    { id: "fresh", content: "New entry.", createdAt: "2026-02-01T00:00:00.000Z" },
  ]);

  assert.deepEqual(searchNotes(reconciled, "", 5), []);
  assert.equal(buildIndexText(reconciled).match(/^- /gm).length, 2);
  assert.equal(maintenanceReport(reconciled).noteCount, 2);
});
