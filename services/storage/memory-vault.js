// Memory vault: note model, compatibility projection and retrieval helpers.
//
// The vault is the canonical store; the legacy `memories` array is a derived
// view of it. Keeping the projection here (pure functions, no I/O) means the
// storage server stays a thin transport and every rule is testable directly.

export const NOTE_TYPES = new Set(["fact", "decision", "lesson", "procedure"]);
export const CONFIDENCE_LEVELS = new Set(["high", "medium", "low"]);

export const MAX_NOTES = 500;
export const MAX_NOTE_CONTENT = 1000;
export const MAX_NOTE_TAGS = 12;
export const MAX_NOTE_TAG_LENGTH = 40;
export const MAX_NOTE_LINKS = 24;
export const MAX_NOTE_SOURCE = 200;
export const MAX_NOTE_ID_LENGTH = 100;

// Legacy ids are UUIDs, so kebab-case is a style for generated ids only. The
// pattern rejects path separators, whitespace and control characters, which is
// what actually protects the store and the derived index file.
const NOTE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function isNoteId(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_NOTE_ID_LENGTH &&
    NOTE_ID_PATTERN.test(value)
  );
}

function isTimestamp(value) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function clampString(value, limit) {
  return typeof value === "string" ? value.slice(0, limit) : "";
}

/** A legacy memory entry becomes a note with default metadata. */
export function legacyToNote(entry) {
  const createdAt = isTimestamp(entry?.createdAt)
    ? entry.createdAt
    : new Date(0).toISOString();

  return {
    id: entry.id,
    content: entry.content,
    createdAt,
    updatedAt: createdAt,
    revision: 0,
    type: "fact",
    tags: [],
    links: [],
    confidence: "medium",
    source: "",
  };
}

/** Fill in any field a hand-edited or older note is missing. */
export function normalizeNote(note) {
  const base = legacyToNote(note);
  const updatedAt = isTimestamp(note?.updatedAt) ? note.updatedAt : base.createdAt;

  return {
    id: base.id,
    content: base.content,
    createdAt: base.createdAt,
    updatedAt,
    revision: Number.isSafeInteger(note?.revision) && note.revision >= 0
      ? note.revision
      : 0,
    type: NOTE_TYPES.has(note?.type) ? note.type : "fact",
    tags: Array.isArray(note?.tags)
      ? note.tags.filter((tag) => typeof tag === "string").slice(0, MAX_NOTE_TAGS)
      : [],
    links: Array.isArray(note?.links)
      ? note.links.filter((link) => typeof link === "string").slice(0, MAX_NOTE_LINKS)
      : [],
    confidence: CONFIDENCE_LEVELS.has(note?.confidence) ? note.confidence : "medium",
    source: clampString(note?.source, MAX_NOTE_SOURCE),
  };
}

/**
 * Read a store in any of its three historical shapes and return the canonical
 * one. `notes` wins when present; otherwise the legacy array is projected.
 */
export function normalizeStore(raw) {
  const revision = Number.isSafeInteger(raw?.revision) && raw.revision >= 0
    ? raw.revision
    : 0;

  if (Array.isArray(raw?.notes)) {
    return {
      version: 1,
      revision,
      notes: raw.notes.map(normalizeNote),
    };
  }

  const memories = Array.isArray(raw?.memories) ? raw.memories : [];
  return {
    version: 1,
    revision,
    notes: memories.map(legacyToNote),
  };
}

/** The legacy API view: exactly the three fields the old clients know. */
export function projectMemories(notes) {
  return notes.map((note) => ({
    id: note.id,
    content: note.content,
    createdAt: note.createdAt,
  }));
}

/** What the storage file holds: canonical notes plus the derived legacy view. */
export function serializeStore(store) {
  return {
    version: 1,
    revision: store.revision,
    notes: store.notes,
    memories: projectMemories(store.notes),
  };
}

export function slugify(content) {
  const words = String(content ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6)
    .join("-");

  return (words || "note").slice(0, 80);
}

function uniqueStrings(values) {
  return [...new Set(values)];
}

/**
 * Validate a note payload for create or update.
 * Returns { ok: true, value } or { ok: false, error, code }.
 */
export function validateNotePayload(body, { notes, creating, now = new Date() }) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, code: "NOTE_INVALID", error: "A note object is required." };
  }

  const allowed = new Set(["id", "content", "type", "tags", "links", "confidence", "source"]);
  const unknown = Object.keys(body).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    return {
      ok: false,
      code: "NOTE_UNKNOWN_FIELD",
      error: `Unknown note field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}.`,
    };
  }

  if (typeof body.content !== "string" || body.content.trim().length === 0) {
    return { ok: false, code: "NOTE_CONTENT_INVALID", error: "content must be a non-empty string." };
  }
  if (body.content.length > MAX_NOTE_CONTENT) {
    return {
      ok: false,
      code: "NOTE_CONTENT_INVALID",
      error: `content must be at most ${MAX_NOTE_CONTENT} characters.`,
    };
  }

  if (body.type !== undefined && !NOTE_TYPES.has(body.type)) {
    return {
      ok: false,
      code: "NOTE_TYPE_INVALID",
      error: `type must be one of ${[...NOTE_TYPES].join(", ")}.`,
    };
  }

  if (body.confidence !== undefined && !CONFIDENCE_LEVELS.has(body.confidence)) {
    return {
      ok: false,
      code: "NOTE_CONFIDENCE_INVALID",
      error: `confidence must be one of ${[...CONFIDENCE_LEVELS].join(", ")}.`,
    };
  }

  if (body.source !== undefined && (typeof body.source !== "string" || body.source.length > MAX_NOTE_SOURCE)) {
    return {
      ok: false,
      code: "NOTE_SOURCE_INVALID",
      error: `source must be a string of at most ${MAX_NOTE_SOURCE} characters.`,
    };
  }

  let tags;
  const tagsProvided = body.tags !== undefined;
  if (tagsProvided) {
    if (!Array.isArray(body.tags) || body.tags.length > MAX_NOTE_TAGS) {
      return {
        ok: false,
        code: "NOTE_TAGS_INVALID",
        error: `tags must be an array of at most ${MAX_NOTE_TAGS} strings.`,
      };
    }
    for (const tag of body.tags) {
      if (typeof tag !== "string" || tag.trim().length === 0 || tag.length > MAX_NOTE_TAG_LENGTH) {
        return {
          ok: false,
          code: "NOTE_TAGS_INVALID",
          error: `each tag must be 1-${MAX_NOTE_TAG_LENGTH} characters.`,
        };
      }
      // A tag is rendered into the index line; a newline or control character
      // there would forge a line of its own.
      if (/[\u0000-\u001f\u007f]/.test(tag)) {
        return {
          ok: false,
          code: "NOTE_TAGS_INVALID",
          error: "tags must not contain control characters or newlines.",
        };
      }
    }
    tags = uniqueStrings(body.tags.map((tag) => tag.trim()));
  }

  const existingIds = new Set(notes.map((note) => note.id));
  let links;
  const linksProvided = body.links !== undefined;
  if (linksProvided) {
    if (!Array.isArray(body.links) || body.links.length > MAX_NOTE_LINKS) {
      return {
        ok: false,
        code: "NOTE_LINKS_INVALID",
        error: `links must be an array of at most ${MAX_NOTE_LINKS} note ids.`,
      };
    }
    for (const link of body.links) {
      if (!isNoteId(link)) {
        return { ok: false, code: "NOTE_LINKS_INVALID", error: `"${link}" is not a valid note id.` };
      }
      if (creating && body.id && link === body.id) {
        return { ok: false, code: "NOTE_LINK_SELF", error: "A note cannot link to itself." };
      }
      if (!creating && link === body.id) {
        return { ok: false, code: "NOTE_LINK_SELF", error: "A note cannot link to itself." };
      }
      if (!existingIds.has(link)) {
        return {
          ok: false,
          code: "NOTE_LINK_DANGLING",
          error: `link "${link}" does not resolve to an existing note.`,
        };
      }
    }
    links = uniqueStrings(body.links);
  }

  if (creating && body.id !== undefined && !isNoteId(body.id)) {
    return { ok: false, code: "NOTE_ID_INVALID", error: "id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$." };
  }
  if (creating && body.id !== undefined && existingIds.has(body.id)) {
    return { ok: false, code: "NOTE_ID_CONFLICT", error: `A note with id "${body.id}" already exists.` };
  }

  const iso = now.toISOString();

  return {
    ok: true,
    value: {
      id: body.id,
      content: body.content,
      type: body.type,
      tags: tagsProvided ? tags : undefined,
      links: linksProvided ? links : undefined,
      confidence: body.confidence,
      source: typeof body.source === "string" ? body.source : undefined,
      now: iso,
    },
  };
}

/** The note a create operation produces. */
export function createNote(value) {
  return {
    id: value.id,
    content: value.content,
    createdAt: value.now,
    updatedAt: value.now,
    revision: 0,
    type: value.type ?? "fact",
    tags: value.tags ?? [],
    links: value.links ?? [],
    confidence: value.confidence ?? "medium",
    source: value.source ?? "",
  };
}

/** The note an update operation produces. */
export function updateNote(note, value) {
  return {
    id: note.id,
    content: value.content,
    createdAt: note.createdAt,
    updatedAt: value.now,
    revision: note.revision + 1,
    type: value.type ?? note.type,
    // An omitted field keeps the stored value; a provided empty array clears it.
    tags: value.tags ?? note.tags,
    links: value.links ?? note.links,
    confidence: value.confidence ?? note.confidence,
    source: value.source ?? note.source,
  };
}

/**
 * Reconcile a whole-store compatibility write: the incoming list becomes the
 * note set. Metadata survives for ids that already exist; unknown ids are
 * created with defaults; ids absent from the list are removed.
 */
export function reconcileCompat(notes, memories, now = new Date()) {
  const byId = new Map(notes.map((note) => [note.id, note]));
  const iso = now.toISOString();

  return memories.map((memory) => {
    const existing = byId.get(memory.id);
    if (!existing) {
      return legacyToNote({
        id: memory.id,
        content: memory.content,
        createdAt: memory.createdAt,
      });
    }
    if (existing.content === memory.content) return existing;
    return {
      ...existing,
      content: memory.content,
      updatedAt: iso,
      revision: existing.revision + 1,
    };
  });
}

function tokenize(text) {
  return [...new Set(String(text ?? "").toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])];
}

/**
 * Dependency-free ranked search over content, tags and links. Deterministic:
 * ties fall back to the most recently updated note.
 */
export function searchNotes(notes, query, limit) {
  const tokens = tokenize(query);
  if (tokens.length === 0) return [];

  const scored = notes.map((note) => {
    const contentTokens = new Set(tokenize(note.content));
    const tagTokens = new Set(note.tags.flatMap((tag) => tokenize(tag)));
    const linkTokens = new Set(note.links.flatMap((link) => tokenize(link)));

    let score = 0;
    for (const token of tokens) {
      if (tagTokens.has(token)) score += 3;
      else if (contentTokens.has(token)) score += 2;
      else if (linkTokens.has(token)) score += 1;
    }

    return { note, score };
  })
    .filter((entry) => entry.score > 0)
    .sort((left, right) => (
      right.score - left.score ||
      Date.parse(right.note.updatedAt) - Date.parse(left.note.updatedAt)
    ));

  return scored.slice(0, limit).map(({ note, score }) => ({
    id: note.id,
    score,
    type: note.type,
    confidence: note.confidence,
    tags: note.tags,
    snippet: note.content.length > 160
      ? `${note.content.slice(0, 157)}...`
      : note.content,
  }));
}

function oneLine(text, limit) {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, limit);
}

/** The derived INDEX.md text. Never a second source of truth. */
export function buildIndexText(notes) {
  const lines = [
    "# Memory vault index",
    "",
    `Notes: ${notes.length}. Generated from memory.json; do not edit by hand.`,
    "",
  ];

  for (const note of [...notes].sort((left, right) => left.id.localeCompare(right.id))) {
    // Everything on this line is sanitised: the id, the tags and the summary can
    // come from a hand-edited store, and one newline would forge a second line.
    const tags = note.tags.length
      ? note.tags.map((tag) => oneLine(tag, MAX_NOTE_TAG_LENGTH).replace(/\|/g, "/")).join(",")
      : "-";
    const safeId = String(note.id).replace(/[^A-Za-z0-9._-]/g, "-");
    lines.push(`- [${safeId}](./${safeId}.md) | ${note.type} | ${tags} | ${oneLine(note.content, 80)}`);
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Read-only maintenance report. Never repairs anything: it states what is
 * wrong so the user (or a confirmed write) can decide.
 */
export function maintenanceReport(notes, { staleDays = 180, now = new Date() } = {}) {
  const ids = new Set(notes.map((note) => note.id));
  const inbound = new Map(notes.map((note) => [note.id, 0]));

  const brokenLinks = [];
  for (const note of notes) {
    for (const link of note.links) {
      if (!ids.has(link)) {
        brokenLinks.push({ id: note.id, link });
      } else {
        inbound.set(link, (inbound.get(link) ?? 0) + 1);
      }
    }
  }

  const orphans = notes
    .filter((note) => note.links.length === 0 && (inbound.get(note.id) ?? 0) === 0)
    .map((note) => note.id);

  const normalized = new Map();
  for (const note of notes) {
    const key = note.content.toLowerCase().replace(/\s+/g, " ").trim();
    const group = normalized.get(key);
    if (group) group.push(note.id);
    else normalized.set(key, [note.id]);
  }
  const duplicates = [...normalized.values()].filter((group) => group.length > 1);

  const cutoff = now.getTime() - staleDays * 24 * 60 * 60 * 1000;
  const stale = notes
    .filter((note) => note.confidence === "low" || Date.parse(note.updatedAt) < cutoff)
    .map((note) => ({ id: note.id, confidence: note.confidence, updatedAt: note.updatedAt }));

  return {
    noteCount: notes.length,
    brokenLinks,
    orphans,
    duplicates,
    stale,
    ok: brokenLinks.length === 0 && duplicates.length === 0,
  };
}
