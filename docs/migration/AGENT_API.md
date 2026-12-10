# Lumi Agent API v1

## Transport and common rules

- Base URL: `http://127.0.0.1:4319/api/v1`
- JSON UTF-8 request and response bodies.
- Version is in the URL (`v1`) and each response envelope carries
  `"apiVersion": "1.0"`.
- API server binds to loopback only. Browser CORS is restricted to the
  explicit local origins in `shared/config/agent.json`; arbitrary origins are
  rejected. Native clients without an `Origin` header can call loopback.
- Maximum request body: 2 MiB. Maximum individual image: 1 MiB decoded.
- Request IDs are UUIDs. Session and conversation IDs are opaque bounded
  strings; clients must not use them to select models or permissions.
- Errors use `{ "apiVersion":"1.0", "error": { "code", "message", "details?" } }`.
  `details` contains safe validation information, never secrets or prompts.
- Requests have a configurable deadline (default 120 seconds). Client
  disconnect and explicit cancellation abort the upstream Ollama request.
- The JSON Schema Draft 2020-12 contracts for chat, health, capabilities,
  emotion classification, skill, tool, cancellation, error, and SSE payloads
  are in `shared/contracts/agent-api.schema.json`. Runtime request
  validation rejects unknown fields and response envelopes are checked before
  being sent.

## Endpoints

### Health and capabilities

`GET /health`

```json
{
  "apiVersion": "1.0",
  "status": "ok",
  "service": "lumi-agent-api",
  "capabilities": {
    "chat": true,
    "streaming": true,
    "vision": true,
    "emotion": true,
    "cancellation": true,
    "skills": true,
    "registeredTools": true
  }
}
```

`GET /api/v1/capabilities` returns configured client IDs, supported channels,
streaming/vision/emotion support, body limits and the API version. It does not disclose
secrets or unrestricted local paths.

### Avatar emotion classification

`POST /api/v1/emotion` accepts a bounded assistant reply for the React and WPF
clients' shared emotion classification. The server owns the fixed classification
prompt, model selection, JSON output format, and allowed emotion labels; callers
cannot submit prompts or select models. This endpoint does not persist text.

Request: `{ "requestId": "<uuid>", "clientId": "react|wpf", "sessionId": "<opaque-id>", "text": "<assistant reply>" }`

Response: `{ "apiVersion": "1.0", "requestId": "<uuid>", "clientId": "react|wpf", "sessionId": "<opaque-id>", "emotion": "neutral" }`

React and WPF use their configured client model and emotion-generation options.
Discord is not authorized. Valid emotion labels are `neutral`, `happy`, `pout`,
`shy`, `smug`, `surprised`, and `sparkle`.

### Chat request

`POST /api/v1/chat` returns one complete JSON response.
`POST /api/v1/chat/stream` returns server-sent events.

Request:

```json
{
  "requestId": "4b9d1804-62aa-4ca5-a070-9e7d47977bc6",
  "clientId": "react",
  "channel": "chat",
  "conversationId": "sakura-main",
  "sessionId": "browser-session-id",
  "history": [
    { "role": "user", "content": "Prior user message" },
    { "role": "assistant", "content": "Prior assistant reply" }
  ],
  "conversationContext": {
    "mood": "shy",
    "summary": "The selected conversation is about a project.",
    "instructions": "Keep this discussion concise."
  },
  "message": {
    "text": "What is in this screenshot?",
    "images": [
      { "mimeType": "image/jpeg", "data": "base64-encoded-image" }
    ]
  },
  "activeSkillIds": ["vision-analysis"],
  "manualSkillId": "vision-analysis"
}
```

- Allowed clients: `react`, `wpf`, `discord`.
- Allowed channels: `chat`, `voice`, `ambient`, `vision`.
- `history` is prior user/assistant messages only; system messages and images
  in history are rejected. Policy limits it per client.
- Images are current-request inputs and are forwarded to Ollama as base64
  image data. Image presence selects that client's configured vision model.
- `activeSkillIds` references previously activated skills. The server loads
  instructions from its shared registry; clients cannot submit instructions or
  activate a skill just by naming it in this field.
- `manualSkillId` is an optional conversation-scoped selection. When set, the
  server checks the client's skill allowlist and forces that skill's discovered
  `SKILL.md` into the generation prompt; other automatic skills are suppressed.
  The model may select relevant resources for the already-active skill but
  cannot reject its activation. Omit or set it to `null` for automatic
  multi-skill selection.
- For each chat request, the core sends the current request and the allowed
  skill names/descriptions to the configured local model for automatic
  selection. It supports zero or multiple relevant skills; only selected
  instructions and selected resources are loaded. The provider and model
  configuration are unchanged.
- `conversationId` identifies the persistent client-side conversation;
  `sessionId` independently identifies server session state. React uses a
  distinct stored agent session ID for each conversation so skill activation
  does not leak between chats. Neither ID is used to retrieve or persist
  transcripts on the agent API.
- `conversationContext` is optional per-request mood, summary, and temporary
  instructions for the selected conversation. It is validated and appended
  separately from the configured global personality and long-term memory.
- The server loads personality, selects the model, retrieves memory, and builds
  system context. Clients cannot override those decisions.
- Agent chat does not persist messages; client adapters retain existing storage
  behavior.

## Conversation storage integration

React uses the storage service on port 4317 for persistent
multi-conversation management. WPF retains its existing `sakura-main` saved
history and temporary New Chat behavior, but uses targeted operations for that
record. `GET /api/conversations` lists the version-1 store;
`GET /api/conversations/{id}` retrieves one record and its revision;
`POST /api/conversations` creates a unique record; `PUT` with
`expectedRevision` updates one record; `PATCH` renames it;
`POST /api/conversations/{id}/clear` clears that record; and `DELETE` removes
only that record. Conflicting revisions return HTTP 409. Whole-store
replacement is limited to an initially empty store to prevent stale clients
from overwriting current records.

Conversation IDs and agent session IDs are deliberately separate. React
requests carry only the selected conversation's messages and optional context.
React also persists the optional `manualSkillId` on each conversation record;
legacy records without it remain in automatic-selection mode.
WPF continues its separate history policy and personality. Legacy
`sakura-main` records remain available. WPF storage writes are targeted and
revision-checked.
Discord text and voice history remains process-local and is not persisted.

Complete response:

```json
{
  "apiVersion": "1.0",
  "requestId": "4b9d1804-62aa-4ca5-a070-9e7d47977bc6",
  "conversationId": "sakura-main",
  "sessionId": "browser-session-id",
  "clientId": "react",
  "status": "completed",
  "message": { "role": "assistant", "content": "A concise answer." },
  "model": "llama3.1:latest",
  "finishReason": "stop"
}
```

### SSE stream

Response headers: `Content-Type: text/event-stream`,
`Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`.
Each event is UTF-8, ends with a blank line, and has a JSON `data:` field.

```text
event: meta
data: {"apiVersion":"1.0","requestId":"...","conversationId":"...","sessionId":"...","clientId":"react","model":"llama3.1:latest"}

event: skills
data: {"requestId":"...","available":[{"id":"vision-analysis","name":"vision-analysis","description":"..."}],"selected":[{"id":"vision-analysis","name":"vision-analysis","reason":"The user asks about an image.","automatic":true}],"loadedInstructions":["vision-analysis"],"loadedResources":[]}

event: delta
data: {"requestId":"...","text":"A concise"}

event: delta
data: {"requestId":"...","text":" answer."}

event: done
data: {"apiVersion":"1.0","requestId":"...","status":"completed","finishReason":"stop"}

```

On failure after stream start:

```text
event: error
data: {"apiVersion":"1.0","requestId":"...","error":{"code":"OLLAMA_UNAVAILABLE","message":"The local model service is unavailable."}}

```

On cancellation:

```text
event: cancelled
data: {"apiVersion":"1.0","requestId":"...","status":"cancelled"}

```

An event stream ends after exactly one terminal event (`done`, `error`, or
`cancelled`). No user prompt, memory contents, image data, or model internals
are emitted as event metadata.

### Cancellation

`POST /api/v1/requests/{requestId}/cancel`

```json
{
  "clientId": "react",
  "sessionId": "browser-session-id"
}
```

The server aborts only a request with that ID owned by the same client/session.
Response:

```json
{
  "apiVersion": "1.0",
  "requestId": "4b9d1804-62aa-4ca5-a070-9e7d47977bc6",
  "status": "cancellation_requested"
}
```

Unknown IDs return a structured `REQUEST_NOT_FOUND`; mismatched ownership
returns `REQUEST_FORBIDDEN`. A client disconnect also cancels the upstream call.

### Skill discovery and activation

- `GET /api/v1/skills?clientId=react` returns allowed skill metadata
  (including Agent Skills `name`, `description`, and optional metadata) but
  never instruction bodies.
- `GET /api/v1/skills/{skillId}/resources/{relativePath}?clientId=react`
  loads one bounded resource from that skill's `references/`, `assets/`, or
  `scripts/` directory. Paths are relative to the skill package and are
  checked against traversal and symlink escapes. Script resources are returned
  as data and are never executed.
- `POST /api/v1/skills/{skillId}/activate` takes
  `{ "clientId":"react", "sessionId":"...", "enabled":true }`.
- Unknown/disabled skills return `SKILL_NOT_FOUND` or `SKILL_FORBIDDEN`.
- Manual activation remains scoped to the client/session and in-memory for
  this service. Automatic selection is task-scoped and does not mutate session
  activation state.
- Selected instructions are loaded only from server-owned `SKILL.md` files.
  `allowed-tools` and legacy `requiredToolIds` are descriptive metadata; they
  never grant tool access.
- Non-streaming chat responses include `skillTrace`; streaming emits a
  `skills` event with available IDs, selected IDs/reasons, and loaded
  instructions/resources. Selector failures are surfaced as
  `SKILL_SELECTION_FAILED` warnings while ordinary chat continues.

### Tool discovery and invocation

- `GET /api/v1/tools` returns tool ID, description, JSON input schema,
  `readOnly`, allowed clients, timeout, and `confirmationRequired`.
- `POST /api/v1/tools/{toolId}/invoke` request:

```json
{
  "requestId": "60dfdaef-e800-437b-b586-a6d17b337e91",
  "clientId": "wpf",
  "sessionId": "desktop-session",
  "arguments": {},
  "authorization": { "confirmed": true }
}
```

- Server registry and policy decide whether the client can invoke the tool.
- A tool requiring confirmation rejects missing/false confirmation.
- Tool errors are structured as `TOOL_NOT_FOUND`, `TOOL_FORBIDDEN`,
  `TOOL_CONFIRMATION_REQUIRED`, `TOOL_ARGUMENTS_INVALID`,
  `TOOL_TIMEOUT`, or `TOOL_FAILED`.
- No tool can write files, run a process, invoke a shell, or evaluate code.

## Status codes

`200` success; `400` malformed/schema-invalid input; `401` reserved for future
authentication; `403` forbidden client/session/tool; `404` unknown route/resource;
`409` duplicate active request ID; `413` body/image too large; `415` unsupported
content type; `422` invalid state (such as a skill unavailable to a client);
`429` configured concurrency limit reached; `500` unexpected internal error;
`502` upstream Ollama/storage failure; `504` upstream deadline exceeded.

## Compatibility

Storage API calls continue to use port 4317 and existing endpoints. OmniVoice
continues to use port 8765 and the existing request/response shapes. The agent
does not proxy, rename, or own either service. Migrated clients use the agent
API for model generation while retaining their existing direct storage and
speech integrations.
