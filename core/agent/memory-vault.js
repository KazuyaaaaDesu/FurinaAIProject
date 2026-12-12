// Agent-side memory vault client.
//
// The vault lives in the storage service; this module only reads it, validates
// what comes back, and ranks notes for the prompt. Nothing here writes, and
// nothing here trusts the service further than its own schema.

import { readJsonCapped } from "./upstream-body.js";
import { AgentError } from "./policies.js";

export const MAX_VAULT_NOTES = 200;
const MAX_NOTE_ID = 100;
const MAX_NOTE_CONTENT = 1000;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const NOTE_TYPES = new Set(["fact", "decision", "lesson", "procedure"]);
const CONFIDENCE_LEVELS = new Set(["high", "medium", "low"]);

/** Keep only the fields the prompt needs, bounded and type-checked. */
export function normalizeVaultNote(entry) {
  if (!isRecord(entry)) return null;
  if (typeof entry.id !== "string" || entry.id.length === 0 || entry.id.length > MAX_NOTE_ID) {
    return null;
  }
  if (typeof entry.content !== "string" || entry.content.trim().length === 0) {
    return null;
  }

  const tags = Array.isArray(entry.tags)
    ? entry.tags.filter((tag) => typeof tag === "string" && tag.length <= 40).slice(0, 12)
    : [];

  return {
    id: entry.id,
    content: entry.content.slice(0, MAX_NOTE_CONTENT),
    // Unknown metadata degrades to the conservative defaults rather than
    // dropping the note: content is still useful context, and an unrecognised
    // label must never reach the prompt as if it were trusted provenance.
    type: NOTE_TYPES.has(entry.type) ? entry.type : "fact",
    confidence: CONFIDENCE_LEVELS.has(entry.confidence) ? entry.confidence : "medium",
    tags,
    updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : "",
  };
}

/**
 * Read every note from the vault. Capped read, bounded count, strict shape.
 * Throws AgentError(502) on a malformed or unavailable service, and lets the
 * caller apply the client's memoryFailure policy.
 */
export async function loadVaultNotes({ fetchImpl, config, signal }) {
  let response;

  try {
    response = await fetchImpl(`${config.storageUrl}/api/memory/notes`, {
      signal: AbortSignal.any([
        signal ?? new AbortController().signal,
        AbortSignal.timeout(config.requestTimeoutMs),
      ]),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new AgentError(502, "MEMORY_UNAVAILABLE", "The configured local memory service is unavailable.");
  }

  if (!response.ok) {
    throw new AgentError(502, "MEMORY_UNAVAILABLE", "The configured local memory service is unavailable.");
  }

  // Same cap as the legacy store read: a runaway vault must not be buffered.
  // A body that is not JSON is the service misbehaving, not a client error, so
  // it maps to the same failure as any other malformed vault response.
  let body;
  try {
    body = await readJsonCapped(response);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new AgentError(502, "MEMORY_UNAVAILABLE", "The configured local memory service returned an invalid note store.");
  }

  if (
    !isRecord(body) ||
    body.version !== 1 ||
    !Array.isArray(body.notes) ||
    body.notes.length > MAX_VAULT_NOTES
  ) {
    throw new AgentError(502, "MEMORY_UNAVAILABLE", "The configured local memory service returned an invalid note store.");
  }

  const notes = body.notes.map(normalizeVaultNote).filter(Boolean);

  return {
    notes,
    revision: Number.isSafeInteger(body.revision) ? body.revision : 0,
    warnings: [],
  };
}

function tokenize(text) {
  return [...new Set(String(text ?? "").toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])];
}

/**
 * Rank notes for the prompt. `all` takes the newest notes; `relevant` scores
 * tags above content and falls back to the newest `fallbackMemories` notes when
 * nothing matches, mirroring the legacy behaviour.
 */
export function selectVaultNotes(notes, mode, conversation, currentText, policy) {
  if (mode === "none" || notes.length === 0) return [];

  const byRecency = (left, right) => (
    Date.parse(right.updatedAt || 0) - Date.parse(left.updatedAt || 0)
  );

  if (mode === "all") {
    return [...notes].sort(byRecency).slice(0, policy.maxMemories);
  }

  const recentText = [
    ...conversation.slice(-4).map((message) => message.content),
    currentText,
  ].join(" ");
  const tokens = tokenize(recentText);

  const scored = notes
    .map((note) => {
      const content = new Set(tokenize(note.content));
      const tags = new Set(note.tags.flatMap((tag) => tokenize(tag)));
      let score = 0;
      for (const token of tokens) {
        if (tags.has(token)) score += 3;
        else if (content.has(token)) score += 2;
      }
      return { note, score };
    })
    .sort((left, right) => right.score - left.score || byRecency(left.note, right.note));

  const matching = scored
    .filter((entry) => entry.score > 0)
    .slice(0, policy.maxMemories)
    .map((entry) => entry.note);

  if (matching.length > 0) return matching;

  return [...notes].sort(byRecency).slice(0, policy.fallbackMemories);
}
