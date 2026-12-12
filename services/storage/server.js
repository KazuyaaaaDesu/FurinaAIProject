import http from "node:http";
import {
  mkdir,
  readFile,
  writeFile,
  rename,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  MAX_NOTES,
  buildIndexText,
  createNote,
  isNoteId,
  maintenanceReport,
  normalizeStore,
  projectMemories,
  reconcileCompat,
  searchNotes,
  serializeStore,
  slugify,
  updateNote,
  validateNotePayload,
} from "./memory-vault.js";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const DATA_DIR = process.env.LUMI_STORAGE_DATA_DIR
  ? path.resolve(process.env.LUMI_STORAGE_DATA_DIR)
  : path.join(ROOT, "data");
const CONVERSATIONS_FILE = path.join(DATA_DIR, "conversations.json");
const MEMORY_FILE = path.join(DATA_DIR, "memory.json");
// Derived artifacts live beside the store, never as a second source of truth.
const MEMORY_DIR = path.join(DATA_DIR, "memory");
const MEMORY_INDEX_FILE = path.join(MEMORY_DIR, "INDEX.md");
const MAX_SEARCH_RESULTS = 50;

const HOST = process.env.LUMI_STORAGE_HOST ?? "127.0.0.1";
const PORT = Number(process.env.LUMI_STORAGE_PORT ?? 4317);
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
  throw new Error("LUMI_STORAGE_PORT must be an integer between 0 and 65535.");
}
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_MEMORIES = 200;
const MAX_MEMORY_LENGTH = 1000;
const MAX_CONVERSATION_MESSAGES = 10000;
const MAX_CONVERSATION_TEXT_LENGTH = 100000;
const CONVERSATION_MOODS = new Set([
  "neutral",
  "happy",
  "pout",
  "shy",
  "smug",
  "surprised",
  "sparkle",
]);

const ALLOWED_ORIGINS = new Set([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:5174",
  "http://127.0.0.1:5174",
  "http://localhost:5175",
  "http://127.0.0.1:5175",
]);

let conversationSaveQueue = Promise.resolve();
let memorySaveQueue = Promise.resolve();

async function ensureFiles() {
  await mkdir(DATA_DIR, { recursive: true });
  await mkdir(MEMORY_DIR, { recursive: true });

  for (const [file, initial] of [
    [CONVERSATIONS_FILE, { version: 1, conversations: [] }],
    [MEMORY_FILE, { version: 1, revision: 0, memories: [] }],
  ]) {
    try {
      await readFile(file, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;

      await writeFile(file, JSON.stringify(initial, null, 2), "utf8");
    }
  }
}

function send(res, status, body, origin) {
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }

  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });

  res.end(JSON.stringify(body));
}

async function readBody(req) {
  let raw = "";
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;

    if (size > MAX_BODY_BYTES) {
      const error = new Error("Request body is too large.");
      error.status = 413;
      throw error;
    }

    raw += chunk.toString("utf8");
  }

  try {
    return JSON.parse(raw);
  } catch {
    const error = new Error("Request body must be valid JSON.");
    error.status = 400;
    throw error;
  }
}

// A record accepted by the whole-store PUT must be a usable conversation, not
// just an object. Legacy records may omit mood/timestamps (the read path
// normalises those), but id, title and messages are required.
function validateConversationRecord(conversation) {
  if (
    !conversation ||
    typeof conversation !== "object" ||
    Array.isArray(conversation) ||
    !validateConversationId(conversation.id) ||
    typeof conversation.title !== "string" ||
    conversation.title.trim().length === 0 ||
    conversation.title.length > 120 ||
    !validateConversationMessages(conversation.messages) ||
    (conversation.mood !== undefined && !CONVERSATION_MOODS.has(conversation.mood))
  ) {
    return false;
  }

  for (const field of ["createdAt", "updatedAt"]) {
    if (
      conversation[field] !== undefined &&
      (typeof conversation[field] !== "string" ||
        Number.isNaN(Date.parse(conversation[field])))
    ) {
      return false;
    }
  }

  return true;
}

function validateConversationStore(body) {
  return (
    body &&
    typeof body === "object" &&
    !Array.isArray(body) &&
    body.version === 1 &&
    Array.isArray(body.conversations) &&
    body.conversations.every(validateConversationRecord)
  );
}

function validateConversationId(id) {
  return typeof id === "string" && id.length > 0 && id.length <= 128;
}

function validateConversationMessages(messages) {
  return (
    Array.isArray(messages) &&
    messages.length <= MAX_CONVERSATION_MESSAGES &&
    messages.every((message) =>
      message &&
      typeof message === "object" &&
      !Array.isArray(message) &&
      (message.role === "user" || message.role === "assistant") &&
      typeof message.content === "string" &&
      message.content.length <= MAX_CONVERSATION_TEXT_LENGTH
    )
  );
}

function validateConversationFields(body, { creating = false } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const allowedFields = creating ? new Set([
    "id",
    "title",
    "messages",
    "createdAt",
    "updatedAt",
    "mood",
    "summary",
    "instructions",
    "manualSkillId",
  ]) : new Set([
    "title",
    "messages",
    "mood",
    "summary",
    "instructions",
    "manualSkillId",
    "expectedRevision",
  ]);
  if (Object.keys(body).some((key) => !allowedFields.has(key))) return false;
  if (
    creating &&
    (!validateConversationId(body.id) ||
      typeof body.title !== "string" ||
      body.title.trim().length === 0 ||
      body.title.length > 120 ||
      !validateConversationMessages(body.messages) ||
      !CONVERSATION_MOODS.has(body.mood))
  ) {
    return false;
  }
  for (const field of ["createdAt", "updatedAt"]) {
    if (
      body[field] !== undefined &&
      (typeof body[field] !== "string" ||
        Number.isNaN(Date.parse(body[field])))
    ) {
      return false;
    }
  }
  if (
    body.title !== undefined &&
    (typeof body.title !== "string" ||
      body.title.trim().length === 0 ||
      body.title.length > 120)
  ) {
    return false;
  }
  if (
    body.messages !== undefined &&
    !validateConversationMessages(body.messages)
  ) {
    return false;
  }
  if (
    body.mood !== undefined &&
    !CONVERSATION_MOODS.has(body.mood)
  ) {
    return false;
  }
  for (const field of ["summary", "instructions"]) {
    if (
      body[field] !== undefined &&
      body[field] !== null &&
      (typeof body[field] !== "string" ||
        body[field].length > MAX_CONVERSATION_TEXT_LENGTH)
    ) {
      return false;
    }
  }
  if (
    body.manualSkillId !== undefined &&
    body.manualSkillId !== null &&
    (typeof body.manualSkillId !== "string" ||
      !/^[a-z0-9-]{1,64}$/.test(body.manualSkillId))
  ) {
    return false;
  }
  if (
    body.expectedRevision !== undefined &&
    (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0)
  ) {
    return false;
  }
  return true;
}

function conversationError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

async function mutateConversationStore(operation) {
  const queued = conversationSaveQueue.then(async () => {
    const store = await readStore(CONVERSATIONS_FILE);
    if (!validateConversationStore(store)) {
      throw conversationError(
        500,
        "CONVERSATION_STORE_INVALID",
        "The conversation store has an unexpected format.",
      );
    }
    return operation(store);
  });
  conversationSaveQueue = queued.catch(() => {});
  return queued;
}

function findConversation(store, id) {
  return store.conversations.find((conversation) => conversation.id === id);
}

function conversationWithRevision(conversation) {
  return { ...conversation, revision: conversation.revision ?? 0 };
}

function requireExpectedRevision(conversation, expectedRevision) {
  const currentRevision = conversation.revision ?? 0;
  if (expectedRevision !== currentRevision) {
    throw conversationError(
      409,
      "CONVERSATION_REVISION_CONFLICT",
      "This conversation changed elsewhere. Reload it before saving.",
    );
  }
  return currentRevision;
}

async function saveConversationStore(store) {
  await atomicSave(CONVERSATIONS_FILE, store, "conversations");
}

function validateMemoryStore(body) {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    body.version !== 1 ||
    !Array.isArray(body.memories) ||
    body.memories.length > MAX_MEMORIES
  ) {
    return false;
  }

  const ids = new Set();

  return body.memories.every((memory) => {
    if (
      !memory ||
      typeof memory !== "object" ||
      Array.isArray(memory) ||
      typeof memory.id !== "string" ||
      memory.id.length === 0 ||
      memory.id.length > 100 ||
      ids.has(memory.id) ||
      typeof memory.content !== "string" ||
      memory.content.trim().length === 0 ||
      memory.content.length > MAX_MEMORY_LENGTH ||
      typeof memory.createdAt !== "string" ||
      Number.isNaN(Date.parse(memory.createdAt))
    ) {
      return false;
    }

    ids.add(memory.id);
    return true;
  });
}

async function atomicSave(file, data, prefix) {
  const tempFile = path.join(
    DATA_DIR,
    `${prefix}-${randomUUID()}.tmp`,
  );

  try {
    await writeFile(tempFile, JSON.stringify(data, null, 2), {
      encoding: "utf8",
      flag: "wx",
    });

    await rename(tempFile, file);
  } catch (error) {
    await unlink(tempFile).catch(() => {});
    throw error;
  }
}

async function readStore(file) {
  const contents = await readFile(file, "utf8");
  return JSON.parse(contents.replace(/^\uFEFF/, ""));
}

async function atomicWriteText(file, text, prefix) {
  const tempFile = path.join(DATA_DIR, `${prefix}-${randomUUID()}.tmp`);

  try {
    await writeFile(tempFile, text, { encoding: "utf8", flag: "wx" });
    await rename(tempFile, file);
  } catch (error) {
    await unlink(tempFile).catch(() => {});
    throw error;
  }
}

async function readMemoryStore() {
  return normalizeStore(await readStore(MEMORY_FILE));
}

// The index is derived: a failure to write it must never fail the write that
// made it stale, because the next successful write regenerates it.
async function rebuildIndex(notes) {
  try {
    await atomicWriteText(MEMORY_INDEX_FILE, buildIndexText(notes), "index");
  } catch (error) {
    console.error(JSON.stringify({
      event: "memory-index-error",
      code: error.code ?? null,
    }));
  }
}

async function saveMemoryStore(store) {
  await atomicSave(MEMORY_FILE, serializeStore(store), "memory");
  await rebuildIndex(store.notes);
}

// One queue for every memory mutation, so a note write and a compatibility
// write can never interleave their read-modify-write cycles.
async function mutateMemoryStore(operation) {
  const run = memorySaveQueue.then(async () => {
    const store = await readMemoryStore();
    const { next, value } = await operation(store);
    await saveMemoryStore(next);
    return value;
  });

  memorySaveQueue = run.catch(() => {});
  return run;
}

function storageError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);

  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return send(res, 403, { error: "Origin not allowed." }, null);
  }

  if (req.method === "OPTIONS") {
    if (!origin || !ALLOWED_ORIGINS.has(origin)) {
      return send(res, 403, { error: "Origin not allowed." }, null);
    }

    res.writeHead(204, {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "600",
      Vary: "Origin",
    });

    return res.end();
  }

  try {
    if (req.method === "GET" && url.pathname === "/api/health") {
      return send(res, 200, { status: "ok", storage: "D:" }, origin);
    }

    // Existing conversation endpoints
    if (req.method === "GET" && url.pathname === "/api/conversations") {
      return send(
        res,
        200,
        await readStore(CONVERSATIONS_FILE),
        origin,
      );
    }

    if (req.method === "POST" && url.pathname === "/api/conversations") {
      const body = await readBody(req);
      if (!validateConversationFields(body, { creating: true })) {
        return send(
          res,
          400,
          { error: "Conversation fields are invalid." },
          origin,
        );
      }

      const created = await mutateConversationStore(async (store) => {
        if (findConversation(store, body.id)) {
          throw conversationError(
            409,
            "CONVERSATION_ALREADY_EXISTS",
            "A conversation with this ID already exists.",
          );
        }
        const now = new Date().toISOString();
        const conversation = {
          id: body.id,
          title: body.title.trim(),
          messages: body.messages,
          createdAt: body.createdAt ?? now,
          updatedAt: body.updatedAt ?? now,
          mood: body.mood,
          ...(body.summary !== undefined ? { summary: body.summary } : {}),
          ...(body.instructions !== undefined
            ? { instructions: body.instructions }
            : {}),
          ...(body.manualSkillId !== undefined
            ? { manualSkillId: body.manualSkillId }
            : {}),
          revision: 1,
        };
        store.conversations.push(conversation);
        await saveConversationStore(store);
        return conversationWithRevision(conversation);
      });
      return send(res, 201, { conversation: created }, origin);
    }

    const conversationRoute = url.pathname.match(
      /^\/api\/conversations\/([^/]+)(?:\/(clear))?$/,
    );
    if (conversationRoute) {
      let id;
      try {
        id = decodeURIComponent(conversationRoute[1]);
      } catch {
        return send(res, 400, { error: "Conversation ID is invalid." }, origin);
      }
      if (!validateConversationId(id)) {
        return send(res, 400, { error: "Conversation ID is invalid." }, origin);
      }

      if (req.method === "GET" && !conversationRoute[2]) {
        const store = await readStore(CONVERSATIONS_FILE);
        if (!validateConversationStore(store)) {
          throw conversationError(
            500,
            "CONVERSATION_STORE_INVALID",
            "The conversation store has an unexpected format.",
          );
        }
        const conversation = findConversation(store, id);
        if (!conversation) {
          return send(res, 404, { error: "Conversation not found." }, origin);
        }
        return send(
          res,
          200,
          { conversation: conversationWithRevision(conversation) },
          origin,
        );
      }

      if (req.method === "PUT" && !conversationRoute[2]) {
        const body = await readBody(req);
        if (
          !validateConversationFields(body) ||
          !Number.isSafeInteger(body.expectedRevision)
        ) {
          return send(res, 400, { error: "Conversation update is invalid." }, origin);
        }
        const updated = await mutateConversationStore(async (store) => {
          const current = findConversation(store, id);
          if (!current) {
            throw conversationError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.");
          }
          const revision = requireExpectedRevision(current, body.expectedRevision);
          const next = {
            ...current,
            ...Object.fromEntries(
              ["title", "messages", "mood", "summary", "instructions", "manualSkillId"]
                .filter((field) => Object.hasOwn(body, field))
                .map((field) => [field, body[field]]),
            ),
            updatedAt: new Date().toISOString(),
            revision: revision + 1,
          };
          store.conversations = store.conversations.map((item) =>
            item.id === id ? next : item,
          );
          await saveConversationStore(store);
          return conversationWithRevision(next);
        });
        return send(res, 200, { conversation: updated }, origin);
      }

      if (req.method === "PATCH" && !conversationRoute[2]) {
        const body = await readBody(req);
        if (
          !body ||
          typeof body !== "object" ||
          Object.keys(body).some((key) => !["title", "expectedRevision"].includes(key)) ||
          typeof body.title !== "string" ||
          body.title.trim().length === 0 ||
          body.title.length > 120 ||
          !Number.isSafeInteger(body.expectedRevision) ||
          body.expectedRevision < 0
        ) {
          return send(res, 400, { error: "Conversation rename is invalid." }, origin);
        }
        const renamed = await mutateConversationStore(async (store) => {
          const current = findConversation(store, id);
          if (!current) {
            throw conversationError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.");
          }
          const revision = requireExpectedRevision(current, body.expectedRevision);
          const next = {
            ...current,
            title: body.title.trim(),
            updatedAt: new Date().toISOString(),
            revision: revision + 1,
          };
          store.conversations = store.conversations.map((item) =>
            item.id === id ? next : item,
          );
          await saveConversationStore(store);
          return conversationWithRevision(next);
        });
        return send(res, 200, { conversation: renamed }, origin);
      }

      if (req.method === "POST" && conversationRoute[2] === "clear") {
        const body = await readBody(req);
        if (
          !body ||
          Object.keys(body).some((key) => key !== "expectedRevision") ||
          !Number.isSafeInteger(body.expectedRevision) ||
          body.expectedRevision < 0
        ) {
          return send(res, 400, { error: "Conversation clear request is invalid." }, origin);
        }
        const cleared = await mutateConversationStore(async (store) => {
          const current = findConversation(store, id);
          if (!current) {
            throw conversationError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.");
          }
          const revision = requireExpectedRevision(current, body.expectedRevision);
          const next = {
            ...current,
            messages: [],
            mood: "neutral",
            summary: null,
            instructions: null,
            updatedAt: new Date().toISOString(),
            revision: revision + 1,
          };
          store.conversations = store.conversations.map((item) =>
            item.id === id ? next : item,
          );
          await saveConversationStore(store);
          return conversationWithRevision(next);
        });
        return send(res, 200, { conversation: cleared }, origin);
      }

      if (req.method === "DELETE" && !conversationRoute[2]) {
        const body = await readBody(req);
        if (
          !body ||
          Object.keys(body).some((key) => key !== "expectedRevision") ||
          !Number.isSafeInteger(body.expectedRevision) ||
          body.expectedRevision < 0
        ) {
          return send(res, 400, { error: "Conversation delete request is invalid." }, origin);
        }
        await mutateConversationStore(async (store) => {
          const current = findConversation(store, id);
          if (!current) {
            throw conversationError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.");
          }
          requireExpectedRevision(current, body.expectedRevision);
          store.conversations = store.conversations.filter((item) => item.id !== id);
          await saveConversationStore(store);
        });
        return send(res, 200, { status: "deleted", id }, origin);
      }

      return send(res, 405, { error: "Method not allowed." }, origin);
    }

    if (req.method === "PUT" && url.pathname === "/api/conversations") {
      const body = await readBody(req);

      if (!validateConversationStore(body)) {
        return send(
          res,
          400,
          {
            error:
              "Expected { version: 1, conversations: [...] } where every record has an id, " +
              "a non-empty title and a valid messages array (mood and timestamps are optional for legacy records).",
          },
          origin,
        );
      }

      const initialized = await mutateConversationStore(async (store) => {
        if (store.conversations.length > 0) return false;
        await saveConversationStore(body);
        return true;
      });

      if (!initialized) {
        return send(
          res,
          409,
          {
            error:
              "Whole-store replacement is disabled after conversations exist. Use targeted conversation operations.",
            code: "CONVERSATION_STORE_REPLACEMENT_DISABLED",
          },
          origin,
        );
      }

      return send(res, 200, { status: "saved" }, origin);
    }

    // ---- Memory vault: notes are canonical, /api/memories is the legacy view.
    if (req.method === "GET" && url.pathname === "/api/memories") {
      const store = await readMemoryStore();

      return send(
        res,
        200,
        {
          version: 1,
          revision: store.revision,
          memories: projectMemories(store.notes),
        },
        origin,
      );
    }

    if (req.method === "PUT" && url.pathname === "/api/memories") {
      const body = await readBody(req);

      if (!validateMemoryStore(body)) {
        return send(
          res,
          400,
          {
            error:
              "Expected { version: 1, expectedRevision, memories: [{ id, content, createdAt }] }. " +
              `Maximum ${MAX_MEMORIES} memories; each content must be 1–${MAX_MEMORY_LENGTH} characters.`,
          },
          origin,
        );
      }

      // Compare-and-swap: the client sends the revision it read, and a write that
      // does not match is refused instead of silently replacing newer memories
      // saved by another window.
      if (
        !Number.isSafeInteger(body.expectedRevision) ||
        body.expectedRevision < 0
      ) {
        return send(
          res,
          400,
          {
            error: "expectedRevision must be a non-negative integer.",
            code: "MEMORY_REVISION_REQUIRED",
          },
          origin,
        );
      }

      const unsafe = body.memories.find((memory) => !isNoteId(memory.id));
      if (unsafe) {
        return send(
          res,
          400,
          {
            error: `Memory id "${unsafe.id}" is not a valid note id.`,
            code: "NOTE_ID_INVALID",
          },
          origin,
        );
      }

      const revision = await mutateMemoryStore(async (store) => {
        if (store.revision !== body.expectedRevision) {
          throw storageError(409, "MEMORY_REVISION_CONFLICT", "Memory store changed since it was read.");
        }
        if (body.memories.length > MAX_NOTES) {
          throw storageError(400, "NOTE_LIMIT_REACHED", `The vault holds at most ${MAX_NOTES} notes.`);
        }

        return {
          next: {
            version: 1,
            revision: store.revision + 1,
            notes: reconcileCompat(store.notes, body.memories),
          },
          value: store.revision + 1,
        };
      });

      return send(res, 200, { status: "saved", revision }, origin);
    }

    if (req.method === "GET" && url.pathname === "/api/memory/notes") {
      const store = await readMemoryStore();

      return send(
        res,
        200,
        { version: 1, revision: store.revision, notes: store.notes },
        origin,
      );
    }

    if (req.method === "POST" && url.pathname === "/api/memory/notes") {
      const body = await readBody(req);

      if (!Number.isSafeInteger(body?.expectedRevision) || body.expectedRevision < 0) {
        return send(
          res,
          400,
          {
            error: "expectedRevision must be a non-negative integer.",
            code: "MEMORY_REVISION_REQUIRED",
          },
          origin,
        );
      }
      const expectedRevision = body.expectedRevision;

      const result = await mutateMemoryStore(async (store) => {
        if (store.revision !== expectedRevision) {
          throw storageError(409, "MEMORY_REVISION_CONFLICT", "Memory store changed since it was read.");
        }
        if (store.notes.length >= MAX_NOTES) {
          throw storageError(400, "NOTE_LIMIT_REACHED", `The vault holds at most ${MAX_NOTES} notes.`);
        }

        const payload = { ...(body.note ?? {}) };
        if (payload.id === undefined) {
          const base = slugify(payload.content);
          const taken = new Set(store.notes.map((note) => note.id));
          let candidate = base;
          let suffix = 2;
          while (taken.has(candidate)) {
            candidate = `${base}-${suffix}`;
            suffix += 1;
          }
          payload.id = candidate;
        }

        const validated = validateNotePayload(payload, {
          notes: store.notes,
          creating: true,
        });
        if (!validated.ok) {
          throw storageError(400, validated.code, validated.error);
        }

        const note = createNote(validated.value);

        return {
          next: {
            version: 1,
            revision: store.revision + 1,
            notes: [...store.notes, note],
          },
          value: { note, revision: store.revision + 1 },
        };
      });

      return send(res, 201, { status: "created", ...result }, origin);
    }

    if (url.pathname.startsWith("/api/memory/notes/")) {
      const rawId = url.pathname.slice("/api/memory/notes/".length);

      if (rawId.length === 0 || rawId.includes("/")) {
        return send(res, 404, { error: "Not found." }, origin);
      }

      let id;
      try {
        id = decodeURIComponent(rawId);
      } catch {
        return send(res, 400, { error: "Note id is not valid URL encoding." }, origin);
      }
      if (!isNoteId(id)) {
        return send(
          res,
          400,
          { error: "Note id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$.", code: "NOTE_ID_INVALID" },
          origin,
        );
      }

      if (req.method === "GET") {
        const store = await readMemoryStore();
        const note = store.notes.find((entry) => entry.id === id);

        if (!note) {
          return send(res, 404, { error: "Note not found.", code: "NOTE_NOT_FOUND" }, origin);
        }

        return send(res, 200, { revision: store.revision, note }, origin);
      }

      if (req.method === "PUT") {
        const body = await readBody(req);

        if (!Number.isSafeInteger(body?.expectedRevision) || body.expectedRevision < 0) {
          return send(
            res,
            400,
            {
              error: "expectedRevision must be a non-negative integer.",
              code: "MEMORY_REVISION_REQUIRED",
            },
            origin,
          );
        }
        const expectedRevision = body.expectedRevision;

        const result = await mutateMemoryStore(async (store) => {
          const index = store.notes.findIndex((entry) => entry.id === id);
          if (index === -1) {
            throw storageError(404, "NOTE_NOT_FOUND", "Note not found.");
          }

          const current = store.notes[index];
          if (current.revision !== expectedRevision) {
            throw storageError(409, "NOTE_REVISION_CONFLICT", "The note changed since it was read.");
          }

          const validated = validateNotePayload(
            { ...(body.note ?? {}), id },
            { notes: store.notes, creating: false },
          );
          if (!validated.ok) {
            throw storageError(400, validated.code, validated.error);
          }

          const updated = updateNote(current, validated.value);
          const notes = [...store.notes];
          notes[index] = updated;

          return {
            next: { version: 1, revision: store.revision + 1, notes },
            value: { note: updated, revision: store.revision + 1 },
          };
        });

        return send(res, 200, { status: "saved", ...result }, origin);
      }

      if (req.method === "DELETE") {
        // DELETE carries no body by convention; the note revision comes from the
        // query string so a caller cannot accidentally delete a newer version.
        const rawRevision = url.searchParams.get("expectedRevision");
        const expectedRevision = rawRevision === null ? NaN : Number(rawRevision);

        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
          return send(
            res,
            400,
            {
              error: "expectedRevision must be a non-negative integer query parameter.",
              code: "MEMORY_REVISION_REQUIRED",
            },
            origin,
          );
        }

        const result = await mutateMemoryStore(async (store) => {
          const index = store.notes.findIndex((entry) => entry.id === id);
          if (index === -1) {
            throw storageError(404, "NOTE_NOT_FOUND", "Note not found.");
          }

          const current = store.notes[index];
          if (current.revision !== expectedRevision) {
            throw storageError(409, "NOTE_REVISION_CONFLICT", "The note changed since it was read.");
          }

          const notes = store.notes.filter((entry) => entry.id !== id);
          // Deleting a linked note leaves dangling links on its neighbours. That
          // is reported, never repaired silently, because rewriting other notes
          // is a content change the user did not ask for.
          const danglingLinks = notes
            .filter((entry) => entry.links.includes(id))
            .map((entry) => entry.id);

          return {
            next: { version: 1, revision: store.revision + 1, notes },
            value: { revision: store.revision + 1, danglingLinks },
          };
        });

        return send(res, 200, { status: "deleted", ...result }, origin);
      }
    }

    if (req.method === "GET" && url.pathname === "/api/memory/index") {
      const store = await readMemoryStore();

      return send(
        res,
        200,
        { revision: store.revision, index: buildIndexText(store.notes) },
        origin,
      );
    }

    if (req.method === "GET" && url.pathname === "/api/memory/search") {
      const query = (url.searchParams.get("q") ?? "").trim();
      if (query.length === 0 || query.length > 200) {
        return send(
          res,
          400,
          { error: "q must be 1-200 characters.", code: "SEARCH_QUERY_INVALID" },
          origin,
        );
      }

      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? 10 : Number(rawLimit);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SEARCH_RESULTS) {
        return send(
          res,
          400,
          { error: `limit must be 1-${MAX_SEARCH_RESULTS}.`, code: "SEARCH_LIMIT_INVALID" },
          origin,
        );
      }

      const store = await readMemoryStore();

      return send(
        res,
        200,
        { revision: store.revision, results: searchNotes(store.notes, query, limit) },
        origin,
      );
    }

    if (req.method === "GET" && url.pathname === "/api/memory/maintenance") {
      const store = await readMemoryStore();

      return send(
        res,
        200,
        { revision: store.revision, report: maintenanceReport(store.notes) },
        origin,
      );
    }


    return send(res, 404, { error: "Not found." }, origin);
  } catch (error) {
    const status = error.status ?? 500;

    // Log the shape, not the payload. A raw error object carries absolute paths,
    // environment details and stack frames from this machine into the service log.
    console.error(JSON.stringify({
      event: "storage-error",
      status,
      code: error.code ?? null,
    }));

    return send(
      res,
      status,
      {
        // Internal failures get a fixed message; only deliberate client errors
        // (4xx) may echo their own text back.
        error:
          status < 500 && typeof error.message === "string"
            ? error.message
            : "Storage operation failed.",
        ...(error.code ? { code: error.code } : {}),
      },
      origin,
    );
  }
});

await ensureFiles();

server.listen(PORT, HOST, () => {
  const address = server.address();
  const listeningPort = address && typeof address === "object" ? address.port : PORT;
  console.log(`Fufuu storage server: http://${HOST}:${listeningPort}`);
  console.log(`Conversation file: ${CONVERSATIONS_FILE}`);
  console.log(`Memory file: ${MEMORY_FILE}`);
});