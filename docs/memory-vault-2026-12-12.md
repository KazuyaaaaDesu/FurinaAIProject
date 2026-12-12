# Memory vault — patch notes (2026-12-12)

Implements all phases of
`G:\agents\Documents\lumi-memory-vault-implementation-plan-2026.md`: a canonical
note store for Lumi, a compatibility view for the old memory API, agent-side
retrieval with provenance labels, four memory tools, and a verified migration of
the existing store.

Nothing leaves the machine: no new dependency, no cloud service, no embedding
model, no network endpoint beyond the loopback storage service.

## Contract changes

Callers of the storage service are affected; the old contract is preserved, so
existing clients keep working without changes.

| Endpoint | Method | Change |
|---|---|---|
| `/api/memories` | GET | Unchanged shape, now a projection of the note store. |
| `/api/memories` | PUT | Still requires `expectedRevision`; reconciles into notes, preserving metadata for existing ids. |
| `/api/memory/notes` | GET | New: `{version, revision, notes}`. |
| `/api/memory/notes` | POST | New: `{expectedRevision, note}` → 201. CAS on the **store** revision. |
| `/api/memory/notes/<id>` | GET | New: `{revision, note}`. |
| `/api/memory/notes/<id>` | PUT | New: `{expectedRevision, note}`. CAS on the **note** revision → 409. |
| `/api/memory/notes/<id>` | DELETE | New: `?expectedRevision=` query. CAS on the note revision; reports `danglingLinks`. |
| `/api/memory/index` | GET | New: generated index text. |
| `/api/memory/search` | GET | New: `?q=&limit=` → ranked summaries. |
| `/api/memory/maintenance` | GET | New: broken links, orphans, duplicates, stale notes. |

Error codes: `MEMORY_REVISION_REQUIRED`, `MEMORY_REVISION_CONFLICT`,
`NOTE_NOT_FOUND`, `NOTE_REVISION_CONFLICT`, `NOTE_ID_INVALID`, `NOTE_ID_CONFLICT`,
`NOTE_CONTENT_INVALID`, `NOTE_TYPE_INVALID`, `NOTE_CONFIDENCE_INVALID`,
`NOTE_TAGS_INVALID`, `NOTE_LINKS_INVALID`, `NOTE_LINK_DANGLING`, `NOTE_LINK_SELF`,
`NOTE_UNKNOWN_FIELD`, `NOTE_LIMIT_REACHED`, `SEARCH_QUERY_INVALID`,
`SEARCH_LIMIT_INVALID`.

## Data model

Canonical record in `data/memory.json`:

```
{ id, content, createdAt, updatedAt, revision,
  type: fact|decision|lesson|procedure,
  tags: string[], links: string[], confidence: high|medium|low, source: string }
```

- The file holds `notes` **and** the derived `memories` array. Old readers keep
  working, and a rollback is a file copy.
- Legacy entries (no metadata, no revision) load as `type: fact`,
  `confidence: medium`, `revision: 0`; a file with no `revision` is revision 0.
- Ids accept UUIDs and kebab-case; separators, whitespace and control characters
  are rejected. New ids are generated from the content.
- `links` must resolve to existing notes and cannot point at the note itself.
- `data/memory/INDEX.md` is derived, written after every successful mutation, and
  never fails the mutation.

## Files

**New**

- `services/storage/memory-vault.js` — pure note model: normalisation, legacy
  projection, compatibility reconciliation, keyword search, index rendering,
  maintenance report.
- `core/agent/memory-vault.js` — agent client: capped read, schema validation,
  ranking for `all` / `relevant` / fallback.
- `scripts/migrate-memory-vault.mjs` — dry-run, backup, atomic rename,
  count/id verification.
- `tests/integration/memory-vault.test.js`, `tests/agent/memory-tools.test.js`.

**Changed**

- `services/storage/server.js` — note endpoints, a single mutation queue for
  notes and the compatibility view, derived index rebuild.
- `core/agent/agent.js` — vault path behind `memoryVault.enabled` +
  `memorySource: "vault"`; prompt labels; vault failures mapped to
  `MEMORY_UNAVAILABLE`.
- `core/agent/tool-registry.js` — four memory tools; the invoke gate admits a
  non-read-only tool only when `confirmationRequired` is true.
- `shared/config/agent.json` — `memoryVault` block, `memorySource` for react and
  wpf, memory tools allowlisted for react and wpf only.
- `data/memory.json` — migrated (5 notes, revision 1). Backup:
  `data/memory.pre-vault-2026-12-12T13-15-11-022Z.json`.
- `.gitignore` — the migration backups are not tracked.
- Four existing test stubs now serve the vault route.

## Behaviour

- **Storage.** One queue serialises every mutation. Create conflicts on the store
  revision; edits and deletes conflict on the note revision. A delete reports the
  notes it left dangling instead of silently rewriting them.
- **Agent.** The legacy `/api/memories` path is untouched when the vault is off.
  With the vault on, notes are ranked (`all` by recency, `relevant` by keyword
  with tags weighted above content) and rendered as
  `[type; confidence] <memory-entry>…</memory-entry>`, with `unverified` added
  for low confidence. A malformed, non-JSON or failing vault response is
  `MEMORY_UNAVAILABLE` — never an invented memory.
- **Tools.** `memory.search`, `memory.get`, `memory.maintain` are read-only.
  `memory.propose_write` requires confirmation, reads the store revision, writes
  once with `expectedRevision`, and turns a 409 into `MEMORY_WRITE_CONFLICT`.

## Migration

- Script: refuse to run twice, back up first, write through a temp file, verify
  count and id parity from disk.
- Applied to the real store: 5 memories → 5 notes, revision 0 → 1, verified
  through the live service (ids, content and `createdAt` identical to the
  backup).
- Receipt: `G:\agents\Documents\lumi-memory-vault-migration-receipt-2026.md`.

## Tests

| Area | Coverage |
|---|---|
| Storage | legacy view parity, create/edit/delete CAS, concurrent creates (`[201,409]`), compat reconciliation, index file, search ranking, maintenance, traversal, tag/index injection |
| Agent | vault route selection, prompt labels and escaping, relevant ranking and fallback, malformed and non-JSON responses |
| Tools | discovery scoping (never Discord), argument schemas, 404/409 mapping, confirmation gate, write CAS |

`npm test`: **108 pass, 0 fail**. Lint 0. Build clean. `node --check` clean.

## Defects found and fixed before merge

1. A content-only note edit dropped `tags`/`links`.
2. The agent mapped the vault response (`notes`) to the wrong key (`items`),
   surfacing as `INTERNAL_ERROR`.
3. Unknown `type`/`confidence` values reached the prompt.
4. **Index line injection via tags** (Voriael): a newline in a tag forged an
   extra index line. Now rejected at validation and flattened by the renderer,
   with a test that seeds a hand-edited store.
5. **Non-JSON vault body** (Voriael): mapped to `UPSTREAM_BODY_INVALID` instead
   of `MEMORY_UNAVAILABLE`; the capped read is now inside the client's error
   mapping.

## Upgrade notes for anyone else running this fork

- **Embeddings are not implemented.** `searchMode` is `keyword`; anything else is
  inert. Adding them later needs a local embedding model and does not change the
  note or API contracts.
- **The disk file changed shape.** `notes` is canonical; `memories` is derived.
  A hand edit to `memories` alone is ignored once `notes` exists.
- **Metadata has no UI.** The web and WPF memory editors still use the legacy
  view; tags, links and confidence are editable through the API or tools only.
- **`memory.propose_write` writes immediately** on confirmation — there is no
  draft state or review queue.
- **Rollback:** restore the `memory.pre-vault-*.json` backup over
  `data/memory.json`; the server reads a legacy file without changes.
