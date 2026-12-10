# Agent Skills and registered tools

## Agent Skills format

The agent discovers `skills/<skill-name>/SKILL.md` directories at startup.
The YAML frontmatter supports the Agent Skills fields:

- Required `name` (lowercase letters, digits, hyphens; matches the directory;
  no leading, trailing, or repeated hyphens).
- Required non-empty `description` (up to 1024 characters).
- Optional `license`, `compatibility` (up to 500 characters), and
  string-to-string `metadata`.
- Optional `allowed-tools`, retained as descriptive metadata only.

The previous `id` and `requiredToolIds` fields remain accepted for Lumi skill
compatibility. `id`, when supplied, must equal `name`; every legacy required
tool ID must exist in the fixed tool registry. Neither field grants access.
The existing `general-assistant` and `vision-analysis` instructions remain
intact, with their names/descriptions aligned to the standard.

The parser rejects malformed delimiters, duplicate/unknown fields, invalid
YAML scalars/maps, invalid names, folder mismatches, and invalid field lengths.
It intentionally supports the scalar and simple mapping subset used by Agent
Skills frontmatter; YAML anchors, tags, and arbitrary object construction are
not accepted.

## Automatic selection and progressive loading

1. **Discovery:** Startup scans skill directories, reads only the bounded YAML
   frontmatter, and lists permitted resource paths. `/api/v1/skills?clientId=…`
   exposes allowed names/descriptions and metadata, not instruction bodies.
2. **Selection:** For each agent request, the shared core asks the configured
   local model to select zero or more skills from the request and metadata
   catalog. This uses the already configured client/channel model and provider;
   no model settings or provider configuration are changed. Selection is based
   on model reasoning over descriptions, not keyword matching. Unknown names
   or paths from model output are rejected.
3. **Instructions:** Only selected skills' full `SKILL.md` bodies are loaded.
   The React client's conversation-scoped manual selection is always included
   and suppresses other automatic skill selections for that request.
4. **Resources:** The selector may identify up to three relevant resource
   paths per skill. Only those files are loaded. Resource paths are relative
   to their skill and limited to `references/`, `assets/`, or `scripts/`.
   Binary resources are available as bounded base64 data through the resource
   API; only UTF-8 resources are added to model context.

Automatic selections are task-scoped, not written to shared session state.
This prevents concurrent conversations from inheriting one another's
automatically selected skills. Legacy manual activations remain scoped to the
client/session manager. A selector failure leaves ordinary chat available,
adds a `SKILL_SELECTION_FAILED` warning, and is logged.

The API emits a `skills` SSE event before response deltas; non-streaming chat
responses include `skillTrace`. Traces report available/selected skill IDs,
selection reasons, loaded instructions/resources, and warnings. Startup logs
the discovered skill catalog. The React client displays a compact selected
skill label. Resource reads are available to authorized clients at
`GET /api/v1/skills/{skillId}/resources/{relativePath}?clientId=...`.

## Manual conversation skill selection

The React chat supports `/skill` (open the registry-backed selector),
`/skill <name>` (select an installed skill), `/skill off` (resume automatic
selection), and `/skills` (list installed skill descriptions). The selected
skill ID is stored on that conversation record and restored when switching
chats; new chats default to automatic selection.

Manual mode is explicit in the chat request. The shared agent resolves the ID
against the client's existing allowlist and always loads that skill's actual
`SKILL.md`; the model does not decide whether the selected skill is active.
The model may choose relevant listed resources for that already-active skill.
Other skills are not automatically added in manual mode. Skill trace data
identifies manual versus automatic mode, loaded skill documents/resources, and
confirms whether instruction text was included in the generation request.

WPF and Discord can send the same optional conversation-scoped `manualSkillId`
through the shared API. Their interfaces do not yet expose a skill selector;
requests that omit it retain their current automatic selection and history
behavior.

## Client behavior

React, WPF, and Discord use the same registry, selector, loader, agent
orchestration, and client authorization policy. Skill visibility remains
controlled by each client's `allowedSkillIds` in `shared/config/agent.json`.
React persistent conversation identity, WPF history, Discord's separate
in-process text/voice histories, each client's memories, and the separate
personality files are unchanged.

## Permission and execution boundaries

- Skill instructions, resource contents, `allowed-tools`, and
  `requiredToolIds` cannot grant tools or alter client policy.
- The tool registry and client allowlists remain the sole authority.
- A skill resource read is limited to regular files beneath that skill's
  `references/`, `assets/`, or `scripts/` directories, with real-path checks
  against symlink escapes and a 512 KiB per-file limit.
- Scripts are never executed by discovery, selection, resource loading, or
  agent orchestration. Resource loading returns their content only.
- The agent does not expose shell, terminal, process, arbitrary filesystem,
  unrestricted Python, or generic URL execution capabilities.
- Selected skill content and resources are framed as untrusted supplemental
  context. The final system boundary explicitly preserves system instructions,
  privacy/safety rules, and tool authorization.

## Registered read-only tools

| Tool ID | Purpose | Arguments | Clients | Confirmation |
|---|---|---|---|---|
| `ollama.list_models` | List models exposed by the configured local Ollama `/api/tags` endpoint | `{}` | React, WPF, Discord | Required |
| `agent.get_status` | Return non-sensitive local agent service status | `{}` | React, WPF, Discord | Not required |

Tool arguments, authorization, deadlines, and output limits remain centralized
in the existing registry. Skill activation does not invoke tools. API logs
record tool ID, request ID, client, status, and duration without logging
arguments or secrets.
