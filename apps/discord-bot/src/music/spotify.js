// Spotify metadata only (Web API client credentials). Spotify audio is never
// streamed: titles are resolved to YouTube audio by the caller.
// Credentials come from the ignored env file and are never logged or echoed.

import { MusicError, sanitizeDisplayText } from "./queue.js";

const DEFAULT_TOKEN_URL = "https://accounts.spotify.com/api/token";
const DEFAULT_API_BASE = "https://api.spotify.com/v1";
const HTTP_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_PLAYLIST_TRACKS = 10;

const SPOTIFY_ID_PATTERN = /^[A-Za-z0-9]{22}$/;
const SPOTIFY_URL_HOSTS = new Set(["open.spotify.com", "play.spotify.com"]);

export function isSpotifyConfigured(env = process.env) {
  return Boolean(
    String(env?.SPOTIFY_CLIENT_ID ?? "").trim()
    && String(env?.SPOTIFY_CLIENT_SECRET ?? "").trim(),
  );
}

export function isSpotifyUrl(rawInput) {
  const raw = String(rawInput ?? "").trim();
  if (/^spotify:/i.test(raw)) return true;
  if (!/^https?:\/\//i.test(raw)) return false;
  try {
    return SPOTIFY_URL_HOSTS.has(new URL(raw).hostname.toLowerCase());
  } catch {
    return false;
  }
}

// Returns { kind: "track", id } | { kind: "playlist", id } |
// { kind: "search", query } | { kind: "unsupported", type } | { kind: "invalid", reason }.
export function parseSpotifyInput(rawInput) {
  const raw = String(rawInput ?? "").trim();
  if (!raw) return { kind: "invalid", reason: "empty" };

  const uriMatch = /^spotify:([a-z]+):([A-Za-z0-9]+)$/i.exec(raw);
  if (uriMatch) {
    const type = uriMatch[1].toLowerCase();
    const id = uriMatch[2];
    if (type === "track" || type === "playlist") {
      if (!SPOTIFY_ID_PATTERN.test(id)) return { kind: "invalid", reason: "id" };
      return { kind: type, id };
    }
    return { kind: "unsupported", type };
  }

  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:\/\//i.test(raw)) {
    return { kind: "invalid", reason: "scheme" };
  }

  if (/^https?:\/\//i.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      return { kind: "invalid", reason: "url" };
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { kind: "invalid", reason: "scheme" };
    }
    if (url.username || url.password) {
      return { kind: "invalid", reason: "credentials" };
    }
    if (!SPOTIFY_URL_HOSTS.has(url.hostname.toLowerCase())) {
      return { kind: "invalid", reason: "host" };
    }
    // Handles locale prefixes such as /intl-en/track/<id>.
    const parts = url.pathname.split("/").filter(Boolean);
    const typeIndex = parts.findIndex((part) =>
      ["track", "playlist", "album", "artist", "episode", "show"].includes(part.toLowerCase()));
    if (typeIndex === -1 || !parts[typeIndex + 1]) {
      return { kind: "invalid", reason: "path" };
    }
    const type = parts[typeIndex].toLowerCase();
    const id = parts[typeIndex + 1];
    if (!SPOTIFY_ID_PATTERN.test(id)) {
      return { kind: "invalid", reason: "id" };
    }
    if (type === "track" || type === "playlist") {
      return { kind: type, id };
    }
    return { kind: "unsupported", type };
  }

  const query = sanitizeDisplayText(raw, 200);
  if (!query) return { kind: "invalid", reason: "empty" };
  return { kind: "search", query };
}

function summarizeTrack(item, maxLength = 120) {
  const name = sanitizeDisplayText(item?.name, maxLength);
  if (!name) return null;
  const artist = sanitizeDisplayText(
    (Array.isArray(item?.artists) ? item.artists : [])
      .map((entry) => entry?.name)
      .filter((entry) => typeof entry === "string" && entry.trim())
      .join(", "),
    maxLength,
  );
  return { name, artist };
}

export function createSpotifyClient({
  env = process.env,
  fetchImpl = fetch,
  now = Date.now,
  tokenUrl = DEFAULT_TOKEN_URL,
  apiBaseUrl = DEFAULT_API_BASE,
  maxPlaylistTracks = DEFAULT_MAX_PLAYLIST_TRACKS,
  timeoutMs = HTTP_TIMEOUT_MS,
} = {}) {
  const clientId = String(env?.SPOTIFY_CLIENT_ID ?? "").trim();
  const clientSecret = String(env?.SPOTIFY_CLIENT_SECRET ?? "").trim();
  const configured = Boolean(clientId && clientSecret);

  let cachedToken = null;
  let tokenExpiresAt = 0;

  async function requestToken() {
    if (!configured) {
      throw new MusicError("spotify_not_configured", "Spotify is not configured.");
    }
    const basic = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
    let response;
    try {
      response = await fetchImpl(tokenUrl, {
        method: "POST",
        headers: {
          Authorization: `Basic ${basic}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new MusicError("spotify_unreachable", "Spotify could not be reached.");
    }
    if (!response.ok) {
      throw new MusicError("spotify_auth_failed", `Spotify login failed (HTTP ${response.status}).`);
    }
    let body;
    try {
      body = await response.json();
    } catch {
      throw new MusicError("spotify_auth_failed", "Spotify returned an unreadable login response.");
    }
    const token = body?.access_token;
    if (typeof token !== "string" || !token) {
      throw new MusicError("spotify_auth_failed", "Spotify returned an invalid login token.");
    }
    const expiresIn = Number(body?.expires_in);
    const lifetimeSeconds = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600;
    cachedToken = token;
    tokenExpiresAt = now() + Math.max(60, lifetimeSeconds - 60) * 1000;
    return token;
  }

  async function getToken(forceRefresh = false) {
    if (!configured) {
      throw new MusicError("spotify_not_configured", "Spotify is not configured.");
    }
    if (forceRefresh) {
      cachedToken = null;
      tokenExpiresAt = 0;
    }
    if (cachedToken && now() < tokenExpiresAt) return cachedToken;
    return requestToken();
  }

  async function apiGet(path, { retryOnUnauthorized = true } = {}) {
    const token = await getToken();
    let response;
    try {
      response = await fetchImpl(`${apiBaseUrl}${path}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new MusicError("spotify_unreachable", "Spotify could not be reached.");
    }
    if (response.status === 401 && retryOnUnauthorized) {
      await getToken(true);
      return apiGet(path, { retryOnUnauthorized: false });
    }
    if (!response.ok) {
      throw new MusicError("spotify_request_failed", `Spotify request failed (HTTP ${response.status}).`);
    }
    try {
      return await response.json();
    } catch {
      throw new MusicError("spotify_invalid", "Spotify returned unreadable metadata.");
    }
  }

  // Resolves parsed input to { kind, name?, tracks: [{ name, artist }] }.
  async function resolveMetadata(parsedInput) {
    if (!configured) {
      throw new MusicError("spotify_not_configured", "Spotify is not configured.");
    }
    const parsed = typeof parsedInput === "string" ? parseSpotifyInput(parsedInput) : parsedInput;
    if (!parsed || parsed.kind === "invalid") {
      throw new MusicError("invalid_input", "That doesn't look like a Spotify link or search.");
    }
    if (parsed.kind === "unsupported") {
      throw new MusicError(
        "spotify_unsupported",
        `Spotify ${parsed.type}s aren't supported — use a track, playlist or search.`,
      );
    }

    if (parsed.kind === "track") {
      const body = await apiGet(`/tracks/${parsed.id}`);
      const track = summarizeTrack(body);
      if (!track) {
        throw new MusicError("spotify_not_found", "I couldn't read that Spotify track.");
      }
      return { kind: "track", tracks: [track] };
    }

    if (parsed.kind === "playlist") {
      const limit = Math.max(1, Math.min(50, Number(maxPlaylistTracks) || DEFAULT_MAX_PLAYLIST_TRACKS));
      const body = await apiGet(`/playlists/${parsed.id}/tracks?limit=${limit}`);
      const entries = Array.isArray(body?.items) ? body.items : [];
      const tracks = entries
        .map((entry) => summarizeTrack(entry?.track))
        .filter(Boolean)
        .slice(0, limit);
      if (tracks.length === 0) {
        throw new MusicError("spotify_empty", "That Spotify playlist has no readable tracks.");
      }
      return {
        kind: "playlist",
        name: sanitizeDisplayText(body?.name, 80),
        tracks,
      };
    }

    const body = await apiGet(
      `/search?q=${encodeURIComponent(parsed.query)}&type=track&limit=1`,
    );
    const match = Array.isArray(body?.tracks?.items) ? body.tracks.items[0] : null;
    const track = summarizeTrack(match);
    if (!track) {
      throw new MusicError("spotify_not_found", "I couldn't find that track on Spotify.");
    }
    return { kind: "track", tracks: [track] };
  }

  return {
    configured,
    resolveMetadata,
    buildYouTubeQuery(track) {
      return sanitizeDisplayText(`${track?.name ?? ""} ${track?.artist ?? ""} audio`.trim(), 200);
    },
  };
}
