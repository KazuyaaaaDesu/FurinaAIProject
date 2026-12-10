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

  const legacy = conversations.find(({ id }) => id === "sakura-main");
  if (legacy) return legacy;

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
