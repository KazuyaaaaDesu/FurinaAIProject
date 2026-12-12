// One-shot migration: memory.json -> vault notes.
//
// Safe by construction:
//  - refuses to run when notes already exist (idempotent, no double migration)
//  - writes a timestamped backup before touching anything
//  - writes through a temp file and rename (atomic on the same volume)
//  - verifies count and id parity after writing, and reports instead of guessing
//
// Usage: node scripts/migrate-memory-vault.mjs [--dry-run]

import { mkdir, readFile, rename, unlink, writeFile, copyFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  normalizeStore,
  projectMemories,
  serializeStore,
} from "../services/storage/memory-vault.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = process.env.LUMI_STORAGE_DATA_DIR
  ? path.resolve(process.env.LUMI_STORAGE_DATA_DIR)
  : path.join(ROOT, "data");
const MEMORY_FILE = path.join(DATA_DIR, "memory.json");
const dryRun = process.argv.includes("--dry-run");

function fail(message) {
  console.error(JSON.stringify({ event: "memory-vault-migration", status: "failed", error: message }));
  process.exit(1);
}

let raw;
try {
  raw = JSON.parse((await readFile(MEMORY_FILE, "utf8")).replace(/^\uFEFF/, ""));
} catch (error) {
  fail(`cannot read ${MEMORY_FILE}: ${error.code ?? error.message}`);
}

if (Array.isArray(raw.notes)) {
  console.log(JSON.stringify({
    event: "memory-vault-migration",
    status: "already-migrated",
    file: MEMORY_FILE,
    notes: raw.notes.length,
  }));
  process.exit(0);
}

const store = normalizeStore(raw);
const legacyCount = Array.isArray(raw.memories) ? raw.memories.length : 0;
const legacyIds = (Array.isArray(raw.memories) ? raw.memories : []).map((entry) => entry.id);

if (store.notes.length !== legacyCount) {
  fail(`note count ${store.notes.length} does not match memory count ${legacyCount}`);
}

const next = serializeStore({
  version: 1,
  revision: store.revision + 1,
  notes: store.notes,
});

const summary = {
  event: "memory-vault-migration",
  status: dryRun ? "dry-run" : "migrated",
  file: MEMORY_FILE,
  fromRevision: store.revision,
  toRevision: next.revision,
  notes: next.notes.length,
  memories: next.memories.length,
  types: next.notes.reduce((counts, note) => {
    counts[note.type] = (counts[note.type] ?? 0) + 1;
    return counts;
  }, {}),
};

if (dryRun) {
  console.log(JSON.stringify(summary));
  process.exit(0);
}

// Backup first, and never overwrite an existing one.
const backupFile = path.join(
  DATA_DIR,
  `memory.pre-vault-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
);
try {
  await writeFile(backupFile, `${JSON.stringify(raw, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
} catch (error) {
  fail(`cannot create backup ${backupFile}: ${error.code ?? error.message}`);
}

await mkdir(DATA_DIR, { recursive: true });
const tempFile = path.join(DATA_DIR, `memory-${randomUUID()}.tmp`);

try {
  await writeFile(tempFile, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  await rename(tempFile, MEMORY_FILE);
} catch (error) {
  await unlink(tempFile).catch(() => {});
  fail(`cannot write ${MEMORY_FILE}: ${error.code ?? error.message}`);
}

// Verify from disk, not from what we think we wrote.
const written = normalizeStore(JSON.parse(await readFile(MEMORY_FILE, "utf8")));
const writtenIds = written.notes.map((note) => note.id);

if (written.notes.length !== legacyCount || writtenIds.join("\u0000") !== legacyIds.join("\u0000")) {
  fail("post-write verification failed: note ids or count differ from the source memories");
}

const projected = projectMemories(written.notes);
if (projected.length !== legacyCount) {
  fail("post-write verification failed: legacy projection length differs");
}

console.log(JSON.stringify({ ...summary, backup: backupFile, verified: true }));
