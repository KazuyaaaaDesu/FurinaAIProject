export function createConversationRecord({
  id = crypto.randomUUID(),
  now = new Date().toISOString(),
} = {}) {
  return {
    id,
    title: "New chat",
    messages: [],
    createdAt: now,
    updatedAt: now,
    mood: "neutral",
    manualSkillId: null,
  };
}

export function selectRestoredConversation(conversations, lastActiveId) {
  if (lastActiveId) {
    const active = conversations.find(({ id }) => id === lastActiveId);
    if (active) return active;
  }

  // A stale lastActiveId falls back to the most recently updated conversation.
  // It used to prefer the legacy "sakura-main" record first, which reopened a
  // months-old transcript even when newer conversations existed; the legacy
  // record now competes on its own updatedAt like any other.
  return [...conversations].sort((a, b) =>
    (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
  )[0] ?? null;
}

export function getOrCreateAgentSessionId(conversationId, storage) {
  const key = `lumi-agent-session:${conversationId}`;
  const existing = storage.getItem(key);
  if (existing) return existing;

  const sessionId = crypto.randomUUID();
  storage.setItem(key, sessionId);
  return sessionId;
}

export function isCurrentConversationResponse(
  responseConversationId,
  activeConversationId,
) {
  return responseConversationId === activeConversationId;
}

export function parseSkillCommand(input) {
  if (/^\/skills$/i.test(input.trim())) return { type: "list" };
  const match = input.trim().match(/^\/skill(?:\s+(.+))?$/i);
  if (!match) return null;
  const argument = match[1]?.trim();
  if (!argument) return { type: "selector" };
  if (argument.toLowerCase() === "off") return { type: "off" };
  return { type: "select", name: argument };
}

export function findSkillByName(skills, requestedName) {
  const normalized = requestedName.toLowerCase();
  return skills.find(({ id, name }) =>
    id.toLowerCase() === normalized || name.toLowerCase() === normalized
  );
}

export function skillLookupErrorMessage(name) {
  return `Unknown skill "${name}". Use /skills to list installed skills, or /skill to open the selector.`;
}

// Memory saves are compare-and-swap: the request carries the revision this
// window last read, and the response is classified here so the decision can be
// tested without rendering the app.
export function buildMemorySaveRequest(revision, memories) {
  return { version: 1, expectedRevision: revision, memories };
}

export function classifyMemorySaveResponse(status, payload) {
  if (status === 409) return { kind: "conflict" };

  if (status < 200 || status >= 300) return { kind: "error", status };

  const revision =
    payload && typeof payload.revision === "number" ? payload.revision : null;

  return { kind: "saved", revision };
}
