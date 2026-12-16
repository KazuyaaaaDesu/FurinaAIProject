import { realpath } from "node:fs/promises";
import path from "node:path";
import { AgentError, isRecord, rejectUnknownKeys } from "./policies.js";
import { readJsonCapped } from "./upstream-body.js";
import { createSetupController } from "./local-setup.js";

const MAX_ARCANATEX_SOURCE_BYTES = 100_000;
const MAX_ARCANATEX_DIAGNOSTICS = 50;
const MAX_ARCANATEX_MESSAGE_CHARS = 500;
// The read cap must sit above the tool's 8 KiB output cap, or a verbose compile
// result would be refused instead of trimmed down to what the tool may return.
const MAX_ARCANATEX_RESPONSE_BYTES = 64 * 1024;

const MAX_MEMORY_SEARCH_LIMIT = 20;
const MEMORY_NOTE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MEMORY_NOTE_TYPES = new Set(["fact", "decision", "lesson", "procedure"]);
const MEMORY_CONFIDENCE_LEVELS = new Set(["high", "medium", "low"]);

function isPathInside(child, parent) {
  const base = path.resolve(parent);
  const target = path.resolve(child);
  return target === base || target.startsWith(base + path.sep);
}

const EMPTY_ARGUMENTS = Object.freeze({
  type: "object",
  properties: {},
  required: [],
  additionalProperties: false,
});

export function createToolRegistry(config, fetchImpl = fetch) {
  const setup = createSetupController({ config, fetchImpl });

  const definitions = new Map([
    ["agent.get_status", {
      id: "agent.get_status",
      description: "Return non-sensitive local agent service status.",
      inputSchema: EMPTY_ARGUMENTS,
      readOnly: true,
      allowedClients: ["react", "wpf", "discord"],
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      confirmationRequired: false,
      handler: async () => ({ status: "ready", service: "lumi-agent-api" }),
    }],
    ["ollama.list_models", {
      id: "ollama.list_models",
      description: "List model names available from the configured local Ollama service.",
      inputSchema: EMPTY_ARGUMENTS,
      readOnly: true,
      allowedClients: ["react", "wpf", "discord"],
      timeoutMs: 5000,
      maxOutputBytes: 8192,
      confirmationRequired: true,
      handler: async ({ signal }) => {
        const response = await fetchImpl(`${config.ollamaUrl}/api/tags`, { signal });
        if (!response.ok) {
          throw new AgentError(502, "TOOL_UPSTREAM_ERROR", "Configured Ollama service returned an error.");
        }
        // Capped read: a stuck model service must not be able to fill memory
        // with a model list that is then rejected as invalid anyway.
        const body = await readJsonCapped(response);
        if (!isRecord(body) || !Array.isArray(body.models)) {
          throw new AgentError(502, "TOOL_UPSTREAM_INVALID", "Configured Ollama service returned an invalid model list.");
        }
        return {
          models: body.models
            .filter((model) => isRecord(model) && typeof model.name === "string")
            .map((model) => model.name),
        };
      },
    }],
    ["arcanatex.compile_check", {
      id: "arcanatex.compile_check",
      description: "Run the local arcanaTeX compile check on Markdown/LaTeX source and return its diagnostics. Requires explicit user confirmation.",
      inputSchema: {
        type: "object",
        properties: {
          source: { type: "string" },
          title: { type: "string" },
          projectPath: { type: "string" },
        },
        required: ["source"],
        additionalProperties: false,
      },
      readOnly: true,
      // Not Discord: its history is untrusted and process-local.
      allowedClients: ["react", "wpf"],
      timeoutMs: 120_000,
      maxOutputBytes: 8192,
      confirmationRequired: true,
      handler: async ({ signal, arguments: args }) => {
        const source = args.source;
        if (typeof source !== "string" || source.trim().length === 0) {
          throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "source must be a non-empty string.");
        }
        if (Buffer.byteLength(source, "utf8") > MAX_ARCANATEX_SOURCE_BYTES) {
          throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "source exceeds 100000 bytes.");
        }

        let title;
        if (args.title !== undefined) {
          if (
            typeof args.title !== "string" ||
            args.title.length > 120 ||
            /[\\/]/.test(args.title)
          ) {
            throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "title must be at most 120 characters and contain no path separators.");
          }
          title = args.title;
        }

        // Only paths that really sit inside a configured root are forwarded, and
        // the check runs on the resolved real path so a symlink cannot escape.
        let projectPath;
        if (args.projectPath !== undefined) {
          if (typeof args.projectPath !== "string" || args.projectPath.trim().length === 0) {
            throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "projectPath must be a non-empty string.");
          }
          const roots = Array.isArray(config.arcanatexProjectRoots)
            ? config.arcanatexProjectRoots
            : [];
          if (roots.length === 0) {
            throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "projectPath is disabled until arcanatexProjectRoots is configured.");
          }
          let resolved;
          try {
            resolved = await realpath(args.projectPath);
          } catch {
            throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "projectPath does not exist.");
          }
          // Resolve the configured roots too: a symlinked or case-variant root
          // would otherwise false-reject a legitimate path inside it. A root that
          // cannot be resolved falls back to its normalised form and simply
          // matches nothing it should not.
          const resolvedRoots = await Promise.all(roots.map(async (root) => {
            try {
              return await realpath(root);
            } catch {
              return path.resolve(root);
            }
          }));
          if (!resolvedRoots.some((root) => isPathInside(resolved, root))) {
            throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "projectPath is outside the configured arcanatexProjectRoots.");
          }
          projectPath = resolved;
        }

        const response = await fetchImpl(`${config.arcanatexUrl}/api/compile`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            source,
            ...(title ? { title } : {}),
            ...(projectPath ? { projectPath } : {}),
          }),
          signal,
        });

        if (!response.ok) {
          throw new AgentError(502, "ARCANATEX_UPSTREAM_ERROR", "The local arcanaTeX service returned an error.");
        }

        // Same capped read as every other upstream: the compile result is bounded
        // by the tool's own output limit, not by the service's goodwill.
        const payload = await readJsonCapped(response, MAX_ARCANATEX_RESPONSE_BYTES);
        if (!isRecord(payload) || typeof payload.status !== "string") {
          throw new AgentError(502, "ARCANATEX_RESPONSE_INVALID", "The local arcanaTeX service returned an invalid compile result.");
        }

        const diagnostics = Array.isArray(payload.diagnostics) ? payload.diagnostics : [];

        // Bounded by the whole serialised result, not just the entry count: 50
        // messages of 500 characters would pass the count cap and still blow the
        // tool's 8 KiB output limit.
        const result = {
          status: payload.status.slice(0, 40),
          engine: typeof payload.engine === "string" ? payload.engine.slice(0, 40) : "tectonic",
          diagnostics: [],
        };

        for (const entry of diagnostics) {
          if (result.diagnostics.length >= MAX_ARCANATEX_DIAGNOSTICS) break;

          const diagnostic = isRecord(entry) ? entry : {};
          result.diagnostics.push({
            severity: typeof diagnostic.severity === "string" ? diagnostic.severity.slice(0, 20) : "info",
            message: typeof diagnostic.message === "string"
              ? diagnostic.message.slice(0, MAX_ARCANATEX_MESSAGE_CHARS)
              : "",
          });

          if (Buffer.byteLength(JSON.stringify(result), "utf8") > 8192 - 128) {
            result.diagnostics.pop();
            break;
          }
        }

        return result;
      },
    }],
    ["memory.search", {
      id: "memory.search",
      description: "Search the local memory vault and return ranked note summaries. Read-only.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "integer" },
        },
        required: ["query"],
        additionalProperties: false,
      },
      readOnly: true,
      allowedClients: ["react", "wpf"],
      timeoutMs: 10_000,
      maxOutputBytes: 4096,
      confirmationRequired: false,
      handler: async ({ signal, arguments: args }) => {
        const query = args.query;
        if (typeof query !== "string" || query.trim().length === 0 || query.length > 200) {
          throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "query must be a string of 1-200 characters.");
        }
        const limit = args.limit === undefined ? 5 : args.limit;
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MEMORY_SEARCH_LIMIT) {
          throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", `limit must be an integer from 1 to ${MAX_MEMORY_SEARCH_LIMIT}.`);
        }

        const response = await fetchImpl(
          `${config.storageUrl}/api/memory/search?q=${encodeURIComponent(query.trim())}&limit=${limit}`,
          { signal },
        );
        if (!response.ok) {
          throw new AgentError(502, "MEMORY_UNAVAILABLE", "The configured local memory service returned an error.");
        }

        const body = await readJsonCapped(response, 16 * 1024);
        if (!isRecord(body) || !Array.isArray(body.results)) {
          throw new AgentError(502, "MEMORY_RESPONSE_INVALID", "The local memory service returned an invalid search result.");
        }

        return {
          revision: Number.isSafeInteger(body.revision) ? body.revision : 0,
          results: body.results.slice(0, limit).map((entry) => {
            const result = isRecord(entry) ? entry : {};
            return {
              id: typeof result.id === "string" ? result.id.slice(0, 100) : "",
              score: Number.isSafeInteger(result.score) ? result.score : 0,
              type: typeof result.type === "string" ? result.type.slice(0, 20) : "fact",
              confidence: typeof result.confidence === "string" ? result.confidence.slice(0, 10) : "medium",
              tags: Array.isArray(result.tags)
                ? result.tags.filter((tag) => typeof tag === "string").slice(0, 12).map((tag) => tag.slice(0, 40))
                : [],
              snippet: typeof result.snippet === "string" ? result.snippet.slice(0, 200) : "",
            };
          }),
        };
      },
    }],
    ["memory.get", {
      id: "memory.get",
      description: "Read one note from the local memory vault by id. Read-only.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      readOnly: true,
      allowedClients: ["react", "wpf"],
      timeoutMs: 10_000,
      maxOutputBytes: 4096,
      confirmationRequired: false,
      handler: async ({ signal, arguments: args }) => {
        // The id becomes a URL path segment, so it is validated here rather than
        // trusted to encodeURIComponent alone.
        if (typeof args.id !== "string" || !MEMORY_NOTE_ID_PATTERN.test(args.id)) {
          throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$.");
        }

        const response = await fetchImpl(
          `${config.storageUrl}/api/memory/notes/${encodeURIComponent(args.id)}`,
          { signal },
        );
        if (response.status === 404) {
          throw new AgentError(404, "NOTE_NOT_FOUND", "No memory note with that id.");
        }
        if (!response.ok) {
          throw new AgentError(502, "MEMORY_UNAVAILABLE", "The configured local memory service returned an error.");
        }

        const body = await readJsonCapped(response, 16 * 1024);
        if (!isRecord(body) || !isRecord(body.note) || typeof body.note.content !== "string") {
          throw new AgentError(502, "MEMORY_RESPONSE_INVALID", "The local memory service returned an invalid note.");
        }

        const note = body.note;
        return {
          revision: Number.isSafeInteger(body.revision) ? body.revision : 0,
          note: {
            id: typeof note.id === "string" ? note.id.slice(0, 100) : "",
            content: note.content.slice(0, 1000),
            type: typeof note.type === "string" ? note.type.slice(0, 20) : "fact",
            confidence: typeof note.confidence === "string" ? note.confidence.slice(0, 10) : "medium",
            tags: Array.isArray(note.tags)
              ? note.tags.filter((tag) => typeof tag === "string").slice(0, 12).map((tag) => tag.slice(0, 40))
              : [],
            revision: Number.isSafeInteger(note.revision) ? note.revision : 0,
            updatedAt: typeof note.updatedAt === "string" ? note.updatedAt.slice(0, 40) : "",
          },
        };
      },
    }],
    ["memory.maintain", {
      id: "memory.maintain",
      description: "Report broken links, orphans, duplicates and stale notes in the local memory vault. Read-only; it never repairs anything.",
      inputSchema: EMPTY_ARGUMENTS,
      readOnly: true,
      allowedClients: ["react", "wpf"],
      timeoutMs: 10_000,
      maxOutputBytes: 8192,
      confirmationRequired: false,
      handler: async ({ signal }) => {
        const response = await fetchImpl(`${config.storageUrl}/api/memory/maintenance`, { signal });
        if (!response.ok) {
          throw new AgentError(502, "MEMORY_UNAVAILABLE", "The configured local memory service returned an error.");
        }

        const body = await readJsonCapped(response, 32 * 1024);
        if (!isRecord(body) || !isRecord(body.report)) {
          throw new AgentError(502, "MEMORY_RESPONSE_INVALID", "The local memory service returned an invalid report.");
        }

        const report = body.report;
        const ids = (value) => (Array.isArray(value) ? value : [])
          .slice(0, 50)
          .map((entry) => (typeof entry === "string" ? entry.slice(0, 100) : null))
          .filter(Boolean);

        return {
          revision: Number.isSafeInteger(body.revision) ? body.revision : 0,
          noteCount: Number.isSafeInteger(report.noteCount) ? report.noteCount : 0,
          ok: report.ok === true,
          brokenLinks: (Array.isArray(report.brokenLinks) ? report.brokenLinks : [])
            .slice(0, 50)
            .map((entry) => ({
              id: typeof entry?.id === "string" ? entry.id.slice(0, 100) : "",
              link: typeof entry?.link === "string" ? entry.link.slice(0, 100) : "",
            })),
          orphans: ids(report.orphans),
          duplicates: (Array.isArray(report.duplicates) ? report.duplicates : []).slice(0, 20).map(ids),
          stale: (Array.isArray(report.stale) ? report.stale : []).slice(0, 50).map((entry) => ({
            id: typeof entry?.id === "string" ? entry.id.slice(0, 100) : "",
            confidence: typeof entry?.confidence === "string" ? entry.confidence.slice(0, 10) : "medium",
          })),
        };
      },
    }],
    ["memory.propose_write", {
      id: "memory.propose_write",
      description: "Propose a new memory note. Requires explicit user confirmation before it is written to the local vault.",
      inputSchema: {
        type: "object",
        properties: {
          content: { type: "string" },
          type: { type: "string" },
          tags: { type: "array" },
          links: { type: "array" },
          confidence: { type: "string" },
        },
        required: ["content"],
        additionalProperties: false,
      },
      readOnly: false,
      allowedClients: ["react", "wpf"],
      timeoutMs: 15_000,
      maxOutputBytes: 4096,
      confirmationRequired: true,
      handler: async ({ signal, arguments: args }) => {
        const note = {};
        if (typeof args.content !== "string" || args.content.trim().length === 0 || args.content.length > 1000) {
          throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "content must be a string of 1-1000 characters.");
        }
        note.content = args.content;
        if (args.type !== undefined) {
          if (!MEMORY_NOTE_TYPES.has(args.type)) {
            throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", `type must be one of ${[...MEMORY_NOTE_TYPES].join(", ")}.`);
          }
          note.type = args.type;
        }
        if (args.confidence !== undefined) {
          if (!MEMORY_CONFIDENCE_LEVELS.has(args.confidence)) {
            throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", `confidence must be one of ${[...MEMORY_CONFIDENCE_LEVELS].join(", ")}.`);
          }
          note.confidence = args.confidence;
        }
        for (const key of ["tags", "links"]) {
          if (args[key] === undefined) continue;
          if (!Array.isArray(args[key]) || args[key].some((value) => typeof value !== "string")) {
            throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", `${key} must be an array of strings.`);
          }
          note[key] = args[key];
        }

        // Read the store revision first: the write is a compare-and-swap, so a
        // note saved between the confirmation and this call is a visible
        // conflict rather than a silent overwrite.
        const current = await fetchImpl(`${config.storageUrl}/api/memory/notes`, { signal });
        if (!current.ok) {
          throw new AgentError(502, "MEMORY_UNAVAILABLE", "The configured local memory service returned an error.");
        }
        const store = await readJsonCapped(current, 16 * 1024);
        if (!isRecord(store) || !Number.isSafeInteger(store.revision)) {
          throw new AgentError(502, "MEMORY_RESPONSE_INVALID", "The local memory service returned an invalid note store.");
        }

        const response = await fetchImpl(`${config.storageUrl}/api/memory/notes`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedRevision: store.revision, note }),
          signal,
        });

        if (response.status === 409) {
          throw new AgentError(409, "MEMORY_WRITE_CONFLICT", "The memory vault changed while the write was prepared. Ask again.");
        }
        if (response.status !== 201 && response.status !== 200) {
          throw new AgentError(502, "MEMORY_WRITE_FAILED", "The local memory service refused the write.");
        }

        const saved = await readJsonCapped(response, 16 * 1024);
        if (!isRecord(saved) || !isRecord(saved.note)) {
          throw new AgentError(502, "MEMORY_RESPONSE_INVALID", "The local memory service returned an invalid note.");
        }

        return {
          status: "created",
          id: typeof saved.note.id === "string" ? saved.note.id.slice(0, 100) : "",
          type: typeof saved.note.type === "string" ? saved.note.type.slice(0, 20) : "fact",
          confidence: typeof saved.note.confidence === "string" ? saved.note.confidence.slice(0, 10) : "medium",
          revision: Number.isSafeInteger(saved.revision) ? saved.revision : 0,
        };
      },
    }],
    ["local.setup", {
      id: "local.setup",
      description: "Report whether a local Lumi tool is installed, running and healthy, or diagnose all of them. Read-only.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string" },
          toolId: { type: "string" },
        },
        required: ["action"],
        additionalProperties: false,
      },
      readOnly: true,
      allowedClients: ["react", "wpf"],
      timeoutMs: 30_000,
      maxOutputBytes: 8192,
      confirmationRequired: false,
      handler: async ({ arguments: args }) => {
        if (args.action === "doctor") {
          const report = await setup.doctor();
          return { action: "doctor", ...report };
        }
        if (args.action !== "status") {
          throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "action must be status or doctor.");
        }
        if (typeof args.toolId !== "string" || args.toolId.length === 0) {
          throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "toolId is required for status.");
        }
        return { action: "status", tool: await setup.status(args.toolId) };
      },
    }],
    ["local.setup.control", {
      id: "local.setup.control",
      description: "Prepare, start or stop a pinned local Lumi service. Requires explicit user confirmation; only processes this tool started can be stopped.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string" },
          toolId: { type: "string" },
        },
        required: ["action", "toolId"],
        additionalProperties: false,
      },
      readOnly: false,
      allowedClients: ["react", "wpf"],
      timeoutMs: 660_000,
      maxOutputBytes: 8192,
      confirmationRequired: true,
      handler: async ({ signal, arguments: args }) => {
        if (!["prepare", "start", "stop"].includes(args.action)) {
          throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "action must be prepare, start or stop.");
        }
        if (typeof args.toolId !== "string" || args.toolId.length === 0) {
          throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "toolId is required.");
        }
        return setup[args.action](args.toolId, { signal });
      },
    }],
  ]);

  return {
    registeredIds() {
      return [...definitions.keys()];
    },
    discover(clientId, allowedIds) {
      return [...definitions.values()]
        .filter((tool) => allowedIds.includes(tool.id) && tool.allowedClients.includes(clientId))
        .map(publicDefinition);
    },
    async invoke(toolId, { clientId, arguments: args, confirmed, allowedIds, signal }) {
      const tool = definitions.get(toolId);
      if (!tool) {
        throw new AgentError(404, "TOOL_NOT_FOUND", "Tool is not registered.");
      }
      // A write tool is only reachable when it demands confirmation; anything
      // else that is not read-only stays forbidden, so no unconfirmed mutation
      // can be invoked through this gate.
      if (
        (!tool.readOnly && tool.confirmationRequired !== true) ||
        !tool.allowedClients.includes(clientId) ||
        !allowedIds.includes(toolId)
      ) {
        throw new AgentError(403, "TOOL_FORBIDDEN", "Tool is not allowed for this client.");
      }
      validateArguments(tool.inputSchema, args);
      if (tool.confirmationRequired && confirmed !== true) {
        throw new AgentError(403, "TOOL_CONFIRMATION_REQUIRED", "Explicit user confirmation is required.");
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(new Error("Tool timed out.")), tool.timeoutMs);
      timeout.unref?.();

      // A cancelled request must reach the tool's own fetch, not just the API's
      // bookkeeping, or "cancel" would only stop the reply.
      const forwardCancel = () => controller.abort(signal?.reason ?? new Error("Request cancelled."));
      if (signal) {
        if (signal.aborted) forwardCancel();
        else signal.addEventListener("abort", forwardCancel, { once: true });
      }

      try {
        // Handlers that take no arguments ignore these; tool handlers that do
        // (arcanatex.compile_check) need their validated arguments and the caller.
        const result = await tool.handler({
          signal: controller.signal,
          arguments: args,
          clientId,
        });
        if (!isRecord(result)) {
          throw new AgentError(502, "TOOL_OUTPUT_INVALID", "Tool returned an invalid result.");
        }
        if (Buffer.byteLength(JSON.stringify(result), "utf8") > tool.maxOutputBytes) {
          throw new AgentError(502, "TOOL_OUTPUT_TOO_LARGE", "Tool result exceeded its output limit.");
        }
        return result;
      } catch (error) {
        if (signal?.aborted) {
          // The API answers a cancelled tool with a 200 "cancelled" body before
          // this error is rendered, so the status is internal only.
          throw new AgentError(499, "REQUEST_CANCELLED", "The request was cancelled.");
        }
        if (controller.signal.aborted) {
          throw new AgentError(504, "TOOL_TIMEOUT", "Tool execution exceeded its configured timeout.");
        }
        if (error instanceof AgentError) throw error;
        throw new AgentError(502, "TOOL_FAILED", "Tool execution failed.");
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", forwardCancel);
      }
    },
  };
}

function validateArguments(schema, value) {
  if (!isRecord(value)) {
    throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "Tool arguments must be an object.");
  }
  rejectUnknownKeys(value, new Set(Object.keys(schema.properties)));
  if (schema.required.some((key) => !(key in value))) {
    throw new AgentError(400, "TOOL_ARGUMENTS_INVALID", "Required tool arguments are missing.");
  }
}

function publicDefinition({ handler, ...definition }) {
  return structuredClone(definition);
}
