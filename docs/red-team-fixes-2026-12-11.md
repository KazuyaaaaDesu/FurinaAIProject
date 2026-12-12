# Lumi — red-team fixes, patch notes

Ticket EL-024. Repo `G:\projects\FurinaAIProject` (fork; `main`), 2026-12-11 → 12.
Nothing pushed. `origin/main` is still `12fa84e`.

## In plain terms

**Lumi can no longer be made to eat memory.** Every reply it receives from the model
service, and every JSON payload from the local storage service, is read through a
size limit — 8 MiB for a model stream, 2 MiB for JSON. Before, a stuck or hostile
local service could stream indefinitely and the agent would buffer all of it. Now
the read stops, the connection is cancelled, and you get a clear error.

**Two windows can no longer silently overwrite each other's memories.** Each save
carries the revision it started from. If something else saved in between, the write
is refused (409) and the newer memories survive, instead of being replaced by what
your window remembered.

**Unsafe text can no longer pretend to be instructions.** Saved memories, summaries
and skill files are still fed to the model, but inside labelled blocks, and any
text that tries to close a block early is escaped. Skill text can't end its own
section and continue as if it were the system.

**Cancelling a tool now actually cancels it.** The cancel endpoint found nothing for
tool calls before; now it does, and the abort reaches the outbound request. A tool
request id can't be reused while it's still running (409), and the same limits chat
already had (409 duplicate, 429 capacity) apply.

**Imports are checked.** Replacing the whole conversation store rejected only "not
an object" before; now a record missing its id, title or messages is refused, while
old legacy records without a mood or timestamps still import.

**Labels tell the truth.** Skills active for the session are reported as automatic
(they were labelled manual), and the "last conversation" fallback opens your newest
chat instead of the months-old legacy transcript.

**Errors stopped leaking.** Storage failures log only `{event, status, code}` and
return a fixed message; stored content, file paths and stack traces no longer reach
the log or the response.

**Upstream URLs are checked at startup.** The model and storage URLs must be http(s),
carry no embedded credentials, and point at loopback unless you explicitly allowlist
a host — so a stray config edit fails loudly instead of quietly redirecting traffic.

## What did not change

- No routing, ports, client policies or personalities were touched.
- No new dependencies. No build or tooling changes.
- No data migration: existing memory and conversation files load as before (the
  memory file gains a `revision` on the next save; legacy files read as revision 0).
- Nothing committed beyond the local lint commit; nothing pushed.

## Behaviour changes worth knowing

- `PUT /api/memories` now **requires** `expectedRevision` and returns the new
  revision. Both in-repo writers were updated — the web app and the WPF memory
  manager (`apps/desktop-wpf/MemoryManagerWindow.xaml.cs`), which previously sent
  the store with no revision and would fail every save with 400. Anything else
  that writes memories must send it too.
- Tool invoke can now answer **409** (duplicate id) and **429** (capacity).
- A cancelled tool call answers **499**; the cancel endpoint still answers
  **200 `cancellation_requested`**.
- `toolDefinition` in `agent-api.schema.json` now **requires** `maxOutputBytes`. Real
  discovery responses already carried it — the schema was the thing that was wrong.

## Verification

- `npm test` — **73 pass, 0 fail** (48 baseline; 51 after the fixes; 73 with the
  gap tests).
- `npm run lint` — **0 problems** (10 pre-existing errors fixed first).
- `npm run build` — clean, TypeScript included.
- `node --check` — clean on every changed JS file.
- Voriael, independent: nine findings PASS on the first pass; one defect found in my
  own S2 trace flag (raw vs escaped block), fixed, re-check PASS. Its own harness
  exercised real 8 MiB/2 MiB overflows, a real 500, real cancellation, and schema
  validation of a live discovery response.

## Files

**New:** `core/agent/upstream-body.js` (capped reads), `core/agent/upstream-config.js`
(URL validation), `core/agent/untrusted-text.js` (prompt delimiters).

**Changed:** `core/agent/agent.js`, `core/agent/tool-registry.js`,
`services/agent-api/server.js`, `services/storage/server.js`,
`shared/contracts/agent-api.schema.json`, `apps/web/src/App.tsx`,
`apps/web/src/conversation-state.js` + `.d.ts`, and four viewer files (lint only).

**Tests:** new `upstream-body`, `upstream-config`, `untrusted-text`, `tool-schema`;
updated `api`, `storage`, `agent-skills`, `conversation-state`.

## Limits

- The S2 trace-flag case with a closing tag is verified by the independent harness
  but not asserted in-repo — it needs a full agent turn.
- No component render test exists (no DOM framework in the repo; adding one means
  new dependencies).
- Ollama and the storage service were exercised with stubs and a local test server,
  never the live services.
- The WPF fix **now compiles**: `dotnet build apps/desktop-wpf/Fufuu.Wpf.csproj -c Debug`
  succeeds with 0 errors on the .NET 10 SDK (10.0.405, installed user-locally at
  `C:\Users\Miggy\.dotnet`). The two `CS0414` warnings are pre-existing and live in
  `Pet/DesktopPetWindow.xaml.cs`, which this patch does not touch. Runtime behaviour
  (a live save, a real 409) has still not been exercised.

Full finding-by-finding record: `G:\agents\Documents\lumi-bugfix-verification-2026.md`.
