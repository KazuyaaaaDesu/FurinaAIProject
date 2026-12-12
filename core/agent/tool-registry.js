import { realpath } from "node:fs/promises";
import path from "node:path";
import { AgentError, isRecord, rejectUnknownKeys } from "./policies.js";
import { readJsonCapped } from "./upstream-body.js";

const MAX_ARCANATEX_SOURCE_BYTES = 100_000;
const MAX_ARCANATEX_DIAGNOSTICS = 50;
const MAX_ARCANATEX_MESSAGE_CHARS = 500;
// The read cap must sit above the tool's 8 KiB output cap, or a verbose compile
// result would be refused instead of trimmed down to what the tool may return.
const MAX_ARCANATEX_RESPONSE_BYTES = 64 * 1024;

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
      if (!tool.readOnly || !tool.allowedClients.includes(clientId) || !allowedIds.includes(toolId)) {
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
