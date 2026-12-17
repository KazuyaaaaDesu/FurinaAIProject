// YouTube audio resolution through a pinned yt-dlp binary.
// Argument lists only — never a shell. No cookies, no accounts, no cookies-from-browser.

import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { MusicError, sanitizeDisplayText } from "./queue.js";

export const PINNED_YTDLP_VERSION = "2026.12.12";
export const PINNED_YTDLP_COMMIT = "0a046790f7f0bbf3b8e8e5d518ed3e1d4f7beb2e";
export const PINNED_FFMPEG_VERSION = "9.1";

const BOT_SOURCE_DIR = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = resolve(BOT_SOURCE_DIR, "../../../..");

const MAX_QUERY_LENGTH = 200;
const MAX_METADATA_BYTES = 1024 * 1024;
const RESOLVE_TIMEOUT_MS = 20_000;
const SOCKET_TIMEOUT_SECONDS = 10;

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
]);

export function defaultYtDlpPath() {
  if (process.env.YTDLP_PATH) return process.env.YTDLP_PATH;
  return process.platform === "win32"
    ? join(REPOSITORY_ROOT, "tools", "yt-dlp", "yt-dlp.exe")
    : "yt-dlp";
}

export function defaultFfmpegPath() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  return process.platform === "win32"
    ? "G:\\tools\\ffmpeg-lgpl\\ffmpeg-n9.1-latest-win64-lgpl-9.1\\bin\\ffmpeg.exe"
    : "ffmpeg";
}

// Returns { kind: "url", url } | { kind: "search", query } | { kind: "invalid", reason }.
export function parseYouTubeInput(rawInput) {
  const raw = String(rawInput ?? "").trim();
  if (!raw) return { kind: "invalid", reason: "empty" };

  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw);
  const isHttp = /^https?:\/\//i.test(raw);

  if (hasScheme && !isHttp) {
    return { kind: "invalid", reason: "scheme" };
  }

  if (isHttp) {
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
    const host = url.hostname.toLowerCase();
    if (!YOUTUBE_HOSTS.has(host)) {
      return { kind: "invalid", reason: "host", host };
    }

    // Only single-video links: playlists, channels and handle pages are not
    // handed to yt-dlp (a playlist URL could still dump many entries).
    const path = url.pathname.toLowerCase();
    const idOk = (value) => /^[A-Za-z0-9_-]{11}$/.test(value);
    if (host === "youtu.be" || host === "www.youtu.be") {
      if (!idOk(url.pathname.split("/").filter(Boolean)[0] ?? "")) {
        return { kind: "invalid", reason: "video" };
      }
    } else if (path === "/watch") {
      if (!idOk(url.searchParams.get("v") ?? "")) {
        return {
          kind: "invalid",
          reason: url.searchParams.has("list") ? "playlist" : "video",
        };
      }
    } else if (path.startsWith("/shorts/") || path.startsWith("/live/")) {
      if (!idOk(url.pathname.split("/").filter(Boolean)[1] ?? "")) {
        return { kind: "invalid", reason: "video" };
      }
    } else if (path.startsWith("/playlist")) {
      return { kind: "invalid", reason: "playlist" };
    } else {
      return { kind: "invalid", reason: "video" };
    }

    return { kind: "url", url: url.toString() };
  }

  const query = sanitizeDisplayText(raw, MAX_QUERY_LENGTH);
  if (!query) return { kind: "invalid", reason: "empty" };
  return { kind: "search", query };
}

// Best-effort canonical watch URL so an already-queued link can be rejected
// before spending a yt-dlp lookup on it.
export function canonicalYouTubeUrl(parsedInput) {
  if (!parsedInput || parsedInput.kind !== "url") return null;
  let url;
  try {
    url = new URL(parsedInput.url);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host === "youtu.be" || host === "www.youtu.be") {
    const id = url.pathname.split("/").filter(Boolean)[0] ?? "";
    return /^[A-Za-z0-9_-]{11}$/.test(id)
      ? `https://www.youtube.com/watch?v=${id}`
      : null;
  }
  const id = url.searchParams.get("v") ?? "";
  return /^[A-Za-z0-9_-]{11}$/.test(id)
    ? `https://www.youtube.com/watch?v=${id}`
    : null;
}

export function buildYtDlpResolveArgs(parsedInput) {
  const target = parsedInput.kind === "url"
    ? parsedInput.url
    : `ytsearch1:${parsedInput.query}`;
  return [
    "--no-config",
    "--no-cache-dir",
    "--no-playlist",
    "--no-warnings",
    "--no-progress",
    "--skip-download",
    "--dump-single-json",
    "--socket-timeout",
    String(SOCKET_TIMEOUT_SECONDS),
    target,
  ];
}

export function buildYtDlpStreamArgs(url) {
  return [
    "--no-config",
    "--no-cache-dir",
    "--no-playlist",
    "--no-warnings",
    "--no-progress",
    "--no-color",
    "-f",
    "bestaudio/best",
    "-o",
    "-",
    url,
  ];
}

export function buildFfmpegStreamArgs({ startSeconds = 0 } = {}) {
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-i",
    "pipe:0",
    "-vn",
    "-sn",
    "-dn",
  ];
  const offset = Math.floor(Number(startSeconds) || 0);
  if (offset > 0) {
    // Output-side seek: decodes and discards until the offset, which works on
    // the non-seekable pipe from yt-dlp.
    args.push("-ss", String(offset));
  }
  args.push("-f", "s16le", "-ar", "48000", "-ac", "2", "pipe:1");
  return args;
}

function runCapture(spawnImpl, command, args, { timeoutMs, maxBytes }) {
  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      child = spawnImpl(command, args, {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      rejectPromise(
        new MusicError("ytdlp_unavailable", "YouTube lookup is unavailable right now."),
      );
      return;
    }

    let settled = false;
    let chunks = [];
    let totalBytes = 0;

    const finish = (settle) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore kill failures on an already-exited child.
      }
      finish(() =>
        rejectPromise(new MusicError("ytdlp_timeout", "YouTube lookup timed out.")),
      );
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        try {
          child.kill();
        } catch {
          // Ignore.
        }
        finish(() =>
          rejectPromise(
            new MusicError("ytdlp_output_too_large", "YouTube returned too much metadata."),
          ),
        );
        return;
      }
      chunks.push(Buffer.from(chunk));
    });

    // Stderr is drained and discarded: keep remote text out of replies and logs.
    child.stderr?.on("data", () => {});

    child.once("error", () => {
      finish(() =>
        rejectPromise(
          new MusicError(
            "ytdlp_unavailable",
            "yt-dlp could not be started. Check that the pinned yt-dlp binary is installed or set YTDLP_PATH.",
          ),
        ),
      );
    });

    child.once("close", (code) => {
      if (code !== 0) {
        finish(() =>
          rejectPromise(
            new MusicError("ytdlp_failed", "YouTube lookup failed. The video may be unavailable or the yt-dlp version may be stale."),
          ),
        );
        return;
      }
      finish(() => resolvePromise(Buffer.concat(chunks).toString("utf8")));
    });
  });
}

export function trackFromYtDlpJson(text, { maxDurationSeconds } = {}) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new MusicError("ytdlp_invalid", "YouTube returned unreadable metadata.");
  }

  if (!data || typeof data !== "object") {
    throw new MusicError("not_found", "I couldn't find a playable YouTube track for that.");
  }

  const entries = Array.isArray(data.entries) ? data.entries : null;
  const item = entries ? entries.find((entry) => entry && typeof entry === "object") : data;
  if (!item) {
    throw new MusicError("not_found", "I couldn't find a playable YouTube track for that.");
  }

  const id = typeof item.id === "string" && /^[A-Za-z0-9_-]{11}$/.test(item.id)
    ? item.id
    : null;
  if (!id) {
    throw new MusicError("not_found", "I couldn't find a playable YouTube track for that.");
  }

  if (item.is_live || item.live_status === "is_live" || item.live_status === "is_upcoming") {
    throw new MusicError("live_unsupported", "Live streams are not supported.");
  }

  const durationSeconds = Number(item.duration);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new MusicError(
      "duration_unknown",
      "That track's duration is unknown, so I won't queue it.",
    );
  }

  if (Number.isFinite(maxDurationSeconds) && durationSeconds > maxDurationSeconds) {
    const minutes = Math.max(1, Math.round(maxDurationSeconds / 60));
    throw new MusicError("too_long", `That track is longer than the ${minutes} minute limit.`);
  }

  const title = sanitizeDisplayText(item.title, 120) || "Untitled track";
  const artist = sanitizeDisplayText(item.channel ?? item.uploader ?? "", 80);

  return {
    id,
    source: "youtube",
    url: `https://www.youtube.com/watch?v=${id}`,
    title,
    artist,
    durationSeconds: Math.round(durationSeconds),
  };
}

export async function resolveYoutubeTrack(input, options = {}) {
  const parsed = typeof input === "string" ? parseYouTubeInput(input) : input;
  if (!parsed || parsed.kind === "invalid") {
    throw new MusicError(
      "invalid_input",
      "Use a YouTube link or a search phrase.",
    );
  }

  const spawnImpl = options.spawnImpl ?? spawn;
  const ytdlpPath = options.ytdlpPath ?? defaultYtDlpPath();
  const output = await runCapture(
    spawnImpl,
    ytdlpPath,
    buildYtDlpResolveArgs(parsed),
    {
      timeoutMs: options.timeoutMs ?? RESOLVE_TIMEOUT_MS,
      maxBytes: options.maxOutputBytes ?? MAX_METADATA_BYTES,
    },
  );

  return trackFromYtDlpJson(output, {
    maxDurationSeconds: options.maxDurationSeconds,
  });
}

// Start `yt-dlp | ffmpeg` producing raw 48 kHz stereo PCM on stdout. Nothing
// is written to disk.
export function startAudioPipeline(track, options = {}) {
  const spawnImpl = options.spawnImpl ?? spawn;
  const ytdlpPath = options.ytdlpPath ?? defaultYtDlpPath();
  const ffmpegPath = options.ffmpegPath ?? defaultFfmpegPath();
  const startSeconds = Math.max(0, Math.floor(Number(options.startSeconds) || 0));
  const spawnOptions = {
    shell: false,
    windowsHide: true,
  };

  const ytdlp = spawnImpl(ytdlpPath, buildYtDlpStreamArgs(track.url), {
    ...spawnOptions,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ffmpeg = spawnImpl(ffmpegPath, buildFfmpegStreamArgs({ startSeconds }), {
    ...spawnOptions,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stopped = false;
  let reportedFailure = false;

  const reportFailure = (reason) => {
    if (stopped || reportedFailure) return;
    reportedFailure = true;
    options.onFailure?.(reason);
  };

  ytdlp.stdout?.on("error", () => {});
  ytdlp.stderr?.on("data", () => {});
  ffmpeg.stderr?.on("data", () => {});
  ffmpeg.stdout?.on("error", () => {});
  ytdlp.stdin?.on?.("error", () => {});

  ytdlp.stdout?.pipe(ffmpeg.stdin);
  ffmpeg.stdin?.on("error", () => {
    // The encoder may close the pipe early when a track is skipped or ducked.
  });

  ytdlp.once?.("error", () => reportFailure("ytdlp_unavailable"));
  ffmpeg.once?.("error", () => reportFailure("ffmpeg_unavailable"));
  ytdlp.once?.("close", (code) => {
    if (code !== 0) reportFailure("ytdlp_failed");
  });
  ffmpeg.once?.("close", (code) => {
    if (code !== 0) reportFailure("ffmpeg_failed");
  });

  const kill = () => {
    if (stopped) return;
    stopped = true;
    for (const child of [ytdlp, ffmpeg]) {
      try {
        if (child && !child.killed) child.kill();
      } catch {
        // Ignore kill failures.
      }
    }
    for (const stream of [ytdlp.stdout, ffmpeg.stdin, ffmpeg.stdout]) {
      try {
        stream?.destroy?.();
      } catch {
        // Ignore destroy failures.
      }
    }
  };

  return { stream: ffmpeg.stdout, kill, process: { ytdlp, ffmpeg } };
}
