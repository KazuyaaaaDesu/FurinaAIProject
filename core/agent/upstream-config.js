import { AgentError } from "./policies.js";

// Upstream base URLs come from configuration, and configuration is a file a
// human edits — not a trust boundary. Without a check, a stray edit points the
// agent's memory or model traffic at any host, over any scheme, with credentials
// embedded in the URL if someone wants them there.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Validate one upstream base URL. Loopback is always allowed; anything else must
 * be listed explicitly in `allowedUpstreamHosts`.
 */
export function validateUpstreamUrl(name, value, allowedHosts = []) {
  if (typeof value !== "string" || !value.trim()) {
    throw new AgentError(500, "CONFIG_INVALID", `${name} must be a non-empty URL.`);
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new AgentError(500, "CONFIG_INVALID", `${name} is not a valid URL.`);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AgentError(
      500,
      "CONFIG_URL_SCHEME_INVALID",
      `${name} must use http or https.`,
    );
  }

  if (url.username || url.password) {
    throw new AgentError(
      500,
      "CONFIG_URL_CREDENTIALS_FORBIDDEN",
      `${name} must not embed credentials.`,
    );
  }

  const host = url.hostname.toLowerCase();
  const optedIn = allowedHosts.some(
    (entry) => String(entry).trim().toLowerCase() === host,
  );

  if (!LOOPBACK_HOSTS.has(host) && !optedIn) {
    throw new AgentError(
      500,
      "CONFIG_URL_HOST_NOT_ALLOWED",
      `${name} points at "${host}", which is not loopback. Add it to allowedUpstreamHosts to allow it deliberately.`,
    );
  }

  return value;
}

/** Validate the upstream URLs in a resolved agent config. Returns the config. */
export function validateAgentConfig(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new AgentError(500, "CONFIG_INVALID", "Agent config must be an object.");
  }

  const allowedHosts = Array.isArray(config.allowedUpstreamHosts)
    ? config.allowedUpstreamHosts
    : [];

  validateUpstreamUrl("ollamaUrl", config.ollamaUrl, allowedHosts);
  validateUpstreamUrl("storageUrl", config.storageUrl, allowedHosts);

  // Optional: only present when the local arcanaTeX tool is configured.
  if (config.arcanatexUrl !== undefined) {
    validateUpstreamUrl("arcanatexUrl", config.arcanatexUrl, allowedHosts);
  }

  return config;
}
