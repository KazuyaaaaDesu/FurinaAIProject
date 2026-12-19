// Guild-scoped music queue, limits and small pure helpers.
// No module-level state: every queue, limiter and session map is created by
// its owner (the music controller).

export const DEFAULT_MAX_QUEUE_LENGTH = 25;
export const DEFAULT_MAX_TRACK_DURATION_SECONDS = 30 * 60;
export const DEFAULT_RATE_LIMIT = Object.freeze({ limit: 6, windowMs: 60_000 });

export class MusicError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MusicError";
    this.code = code;
  }
}

// Remote metadata (titles, artists, playlist names) is untrusted text:
// strip control characters and mass mentions, collapse whitespace, cap length.
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const MENTION_PATTERN = /@everyone|@here|<@[!&]?\d+>|<#\d+>/gi;

export function sanitizeDisplayText(value, maxLength = 120) {
  const cleaned = String(value ?? "")
    .replace(CONTROL_PATTERN, " ")
    .replace(MENTION_PATTERN, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "";
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLength - 1))}…`;
}

export function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  const pad = (value) => String(value).padStart(2, "0");
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(remainder)}`
    : `${minutes}:${pad(remainder)}`;
}

export function createMusicQueue({
  maxLength = DEFAULT_MAX_QUEUE_LENGTH,
  maxDurationSeconds = DEFAULT_MAX_TRACK_DURATION_SECONDS,
} = {}) {
  const items = [];
  let current = null;

  function isDuplicate(url) {
    return (current !== null && current.url === url)
      || items.some((item) => item.url === url);
  }

  return {
    get maxLength() {
      return maxLength;
    },
    get maxDurationSeconds() {
      return maxDurationSeconds;
    },
    get current() {
      return current;
    },
    get size() {
      return items.length;
    },
    // Free slots counting the currently playing track against maxLength.
    get remaining() {
      return Math.max(0, maxLength - items.length - (current ? 1 : 0));
    },
    isDuplicate,
    setCurrent(track) {
      current = track ?? null;
    },
    add(track) {
      if (!track || typeof track.url !== "string" || !track.url) {
        throw new MusicError("invalid_track", "That track could not be queued.");
      }
      if (!Number.isFinite(track.durationSeconds) || track.durationSeconds <= 0) {
        throw new MusicError(
          "invalid_duration",
          "That track has no usable duration.",
        );
      }
      if (track.durationSeconds > maxDurationSeconds) {
        const minutes = Math.max(1, Math.round(maxDurationSeconds / 60));
        throw new MusicError(
          "too_long",
          `That track is longer than the ${minutes} minute limit.`,
        );
      }
      if (isDuplicate(track.url)) {
        throw new MusicError("duplicate", "That track is already queued.");
      }
      const used = items.length + (current ? 1 : 0);
      if (used >= maxLength) {
        throw new MusicError(
          "queue_full",
          `The queue is full (${maxLength} tracks max).`,
        );
      }
      items.push(track);
      return items.length;
    },
    shift() {
      return items.shift() ?? null;
    },
    peek() {
      return items[0] ?? null;
    },
    list() {
      return items.slice();
    },
    removeAt(index) {
      if (!Number.isInteger(index) || index < 0 || index >= items.length) {
        return null;
      }
      return items.splice(index, 1)[0];
    },
    clear() {
      items.length = 0;
      current = null;
    },
  };
}

// Per-guild sliding-window rate limiter.
export function createRateLimiter({
  limit = DEFAULT_RATE_LIMIT.limit,
  windowMs = DEFAULT_RATE_LIMIT.windowMs,
  now = Date.now,
} = {}) {
  const hits = new Map();

  return {
    consume(guildId) {
      const timestamp = now();
      const recent = (hits.get(guildId) ?? [])
        .filter((entry) => timestamp - entry < windowMs);

      if (recent.length >= limit) {
        hits.set(guildId, recent);
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((windowMs - (timestamp - recent[0])) / 1000),
        );
        return { allowed: false, retryAfterSeconds };
      }

      recent.push(timestamp);
      hits.set(guildId, recent);
      return { allowed: true, retryAfterSeconds: 0 };
    },
    reset(guildId) {
      hits.delete(guildId);
    },
  };
}
