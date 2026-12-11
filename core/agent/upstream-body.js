import { AgentError } from "./policies.js";

// Every upstream body is read through a cap. A "local" service is still an
// upstream: a stuck or hostile one can stream unbounded data and the agent would
// buffer all of it in memory before failing. These limits turn that into a fast,
// typed error instead of a slow resource exhaustion.
export const MAX_UPSTREAM_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_UPSTREAM_STREAM_BYTES = 8 * 1024 * 1024;

/**
 * Read a fetch response body as text, aborting once it exceeds `maxBytes`.
 * The stream is cancelled before throwing, so the socket is released rather than
 * left draining in the background.
 */
export async function readBodyCapped(response, maxBytes = MAX_UPSTREAM_JSON_BYTES) {
  if (!response?.body) {
    throw new AgentError(502, "UPSTREAM_BODY_MISSING", "The upstream response had no body.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new AgentError(
          502,
          "UPSTREAM_BODY_TOO_LARGE",
          "The upstream response exceeded the allowed size.",
        );
      }

      text += decoder.decode(value, { stream: true });
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already cancelled or released; nothing further to clean up.
    }
  }

  return text + decoder.decode();
}

/** Read a response body as JSON, applying the same size cap before parsing. */
export async function readJsonCapped(response, maxBytes = MAX_UPSTREAM_JSON_BYTES) {
  const text = await readBodyCapped(response, maxBytes);

  try {
    return JSON.parse(text);
  } catch {
    throw new AgentError(
      502,
      "UPSTREAM_BODY_INVALID",
      "The upstream response was not valid JSON.",
    );
  }
}
