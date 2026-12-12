# Client uniformity + WPF skill parity — patch notes (2026-12-13)

Delivers EL-031 (WPF skill UI/adapter parity) and EL-032 (uniform client profile)
as one update, per the user's instruction. No new dependency, no data migration,
no allowlist broadening.

## Summary

- The WPF desktop client can now discover, select and persist a manual skill the
  same way the web client does.
- Every client — React, WPF, Discord — now shares one behavioural policy. Discord
  gains relevance-based memory and the React personality; that is a deliberate
  behaviour change.
- Two dead fields in the desktop pet window were removed, taking the WPF build to
  0 warnings.

## Contract additions (WPF only, existing server contract)

| Piece | Change |
|---|---|
| Chat request | `manualSkillId` is sent **only** when a skill is selected; omitted means automatic. Field already existed in `shared/contracts/agent-api.schema.json`. |
| Conversation record | `manualSkillId` is read and written on the shared record; the server has accepted it since the conversation-revision work. |
| Storage write | Targeted **PUT** `{expectedRevision, manualSkillId}`. `PATCH` on that route is rename-only (`title` + `expectedRevision`) and rejects this key — see Defect 1. |

## Files

- `apps/desktop-wpf/Services/AgentApiClient.cs` — `manualSkillId` parameter on
  `ChatAsync`/`StreamChatAsync` and in `CreateRequest`; new `GetSkillsAsync`
  (`GET /api/v1/skills?clientId=…`) returning `AgentSkillInfo(id, name)` with a
  shape check.
- `apps/desktop-wpf/MainWindow.xaml` — compact Skill row above the composer:
  label, selector, active-skill status text.
- `apps/desktop-wpf/MainWindow.xaml.cs` — `ConversationInfo.ManualSkillId`, parser,
  chat call passes it, skill list loading, selection handler, 409 reload, active
  display, re-select on conversation switch.
- `apps/desktop-wpf/Pet/DesktopPetWindow.xaml.cs` — removed `_applyingVisibility`
  and `_applyingWindowPosition` (write-only fields, no reads).
- `shared/config/agent.json` — one policy for all clients (below).
- `tests/agent/uniform-profile.test.js` — new config test.
- `tests/agent/policies.test.js`, `memory-compat.test.js`, `agent-skills.test.js` —
  updated to the uniform policy.

## Behaviour — WPF skills

- The selector offers **Automatic** plus exactly the server's `clientId=wpf` list,
  so it cannot present a skill the server would reject for this client.
- Selecting a skill writes it with the conversation's `expectedRevision`.
  - **409** reloads the conversation and re-selects the stored value; it never
    overwrites a newer choice, and the status line says why.
  - An id the server no longer returns stays visible as `… (unavailable)` rather
    than silently reverting to Automatic.
- Automatic clears the field (explicit `null`), matching the web client.
- The background ambient/vision request deliberately sends **no** manual skill.
- On success the choice is persisted on the shared conversation record, so it
  survives restart and is visible to the web client.

## Behaviour — uniform policy

Applied to `react`, `wpf`, `discord`:

| Key | Value |
|---|---|
| `historyLimit` | 7 |
| `memoryMode` | `relevant` |
| `maxMemories` / `fallbackMemories` | 8 / 5 |
| `memoryFailure` | `fail` |
| `memoryPrompt` | React's heading, instructions, bullet format |
| `channelPromptOrder` | `["channel","memory"]` |
| `memorySource` | `vault` |
| `personalityPaths` | `apps/web/src/Personality.md` for all |
| `runtimeOverlayPaths` | `shared/personality/react-runtime.md` for all |
| `generationOptions` | React's profile; Discord `voice` = React `chat`; ambient/emotion keep React's lower values |

Unchanged: each client's `channels`, every `allowedSkillIds`/`allowedToolIds`
(Discord still `general-assistant` + two read-only tools), models, ports, the
memory vault. Ambient (where it exists) stays `historyLimit 0`,
`memoryMode none`.

**Consequences**

- Discord now reads saved memories and uses the React personality.
- A storage outage now fails every client visibly instead of letting WPF or
  Discord answer without memory.
- WPF sends 7 prior messages instead of 29 and relevant notes instead of all.

## Defects found and fixed before delivery

1. **WPF skill write used the wrong verb** (Voriael). `PATCH /api/conversations/{id}`
   is rename-only and returns 400 for `manualSkillId`, so a skill choice could
   never be saved. Switched to the targeted `PUT` the web client uses, then proved
   it against a live storage server: save → 200 and stored; stale revision → 409
   with the stored value intact; `null` → 200 and cleared.
2. `uniform-profile.test.js` did not pin the `emotion` generation block — added.

## Tests

| Command | Result |
|---|---|
| `npm test` | 112 pass, 0 fail |
| `npm run lint` | 0 problems |
| `npm run build` | clean |
| `node --check` | clean on changed JS |
| `dotnet build apps/desktop-wpf/Fufuu.Wpf.csproj -c Debug` | 0 errors, 0 warnings |

## Upgrade notes

- **Behavioural, not cosmetic:** Discord will answer with remembered context and a
  different personality than before.
- No data migration; existing conversations and notes load unchanged.
- `apps/desktop-wpf/Assets/Personality.md` stays on disk as a legacy asset; nothing
  loads it now.
- WPF `/skill` text commands are not implemented; the selector covers the same
  function.

## Limits

- No live UI click-through: the WPF adapter is compiled and reviewed, and the
  server path beneath it is probed live, but nobody clicked the selector in the
  running app (the repo has no C# test project).
