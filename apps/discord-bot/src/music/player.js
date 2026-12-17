// Discord music controller: !lumi play/spotify/pause/resume/skip/stop/queue.
// Reuses the single @discordjs/voice player per guild from voice.js and ducks
// music while Lumi speaks (lumiSpeaking). Only the bot's own player/streams
// are ever stopped.

import {
  AudioPlayerStatus,
  StreamType,
  createAudioResource,
} from "@discordjs/voice";

import * as defaultVoice from "../voice.js";
import {
  DEFAULT_MAX_QUEUE_LENGTH,
  DEFAULT_MAX_TRACK_DURATION_SECONDS,
  MusicError,
  createMusicQueue,
  createRateLimiter,
  formatDuration,
  sanitizeDisplayText,
} from "./queue.js";
import {
  canonicalYouTubeUrl,
  defaultFfmpegPath,
  defaultYtDlpPath,
  parseYouTubeInput,
  resolveYoutubeTrack,
  startAudioPipeline,
} from "./youtube.js";
import {
  createSpotifyClient,
  isSpotifyConfigured,
  isSpotifyUrl,
  parseSpotifyInput,
} from "./spotify.js";

const COMMAND_PATTERN = /^(play|spotify|pause|resume|skip|stop|queue)(?:\s+([\s\S]*))?$/i;
const MAX_QUEUE_LIST_LINES = 10;
const MAX_REPLY_LENGTH = 1900;

const defaultVoiceAdapter = {
  ensureConnection: (message) => defaultVoice.ensureLumiConnection(message),
  getPlayer: (guildId, connection) => defaultVoice.getOrCreateVoicePlayer(connection, guildId),
  isSpeaking: (guildId) => defaultVoice.isLumiSpeaking(guildId),
  onSpeechStateChange: (listener) => defaultVoice.onSpeechStateChange(listener),
  onVoiceCleanup: (listener) => defaultVoice.onVoiceCleanup(listener),
};

function clipReply(text) {
  const value = String(text ?? "");
  if (value.length <= MAX_REPLY_LENGTH) return value;
  return `${value.slice(0, MAX_REPLY_LENGTH - 1)}…`;
}

async function reply(message, text) {
  if (typeof message?.reply === "function") {
    await message.reply(clipReply(text));
  }
}

function invalidYoutubeMessage(parsed) {
  switch (parsed.reason) {
    case "credentials":
      return "Links with a username or password aren't allowed.";
    case "scheme":
      return "Only regular http(s) YouTube links or a search phrase work.";
    case "host":
      return "I only play YouTube links here — paste a YouTube URL or a search phrase.";
    case "playlist":
      return "I can only play single YouTube videos or a search phrase — playlists aren't supported.";
    case "video":
      return "That YouTube link doesn't point to a single video. Paste a video link or a search phrase.";
    case "empty":
      return "Give me a YouTube URL or a search phrase.";
    default:
      return "That link doesn't look right. Paste a YouTube URL or a search phrase.";
  }
}

function trackLine(track) {
  const artist = track.artist ? ` — ${track.artist}` : "";
  return `**${track.title}**${artist} (${formatDuration(track.durationSeconds)})`;
}

export function createMusicController(options = {}) {
  const voice = options.voice ?? defaultVoiceAdapter;
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const ytdlpPath = options.ytdlpPath ?? defaultYtDlpPath();
  const ffmpegPath = options.ffmpegPath ?? defaultFfmpegPath();
  const maxQueueLength = options.maxQueueLength ?? DEFAULT_MAX_QUEUE_LENGTH;
  const maxDurationSeconds = options.maxDurationSeconds ?? DEFAULT_MAX_TRACK_DURATION_SECONDS;
  const maxPlaylistTracks = options.maxPlaylistTracks ?? 10;
  const rateLimiter = createRateLimiter({
    limit: options.rateLimit ?? 6,
    windowMs: options.rateWindowMs ?? 60_000,
    now,
  });
  const spotify = options.spotify ?? createSpotifyClient({
    env,
    fetchImpl: options.fetchImpl,
    now,
    maxPlaylistTracks,
    timeoutMs: options.httpTimeoutMs,
  });

  // guildId -> music session. Owned here; nothing is module-global.
  const sessions = new Map();

  function getSession(guildId) {
    let session = sessions.get(guildId);
    if (!session) {
      session = {
        queue: createMusicQueue({ maxLength: maxQueueLength, maxDurationSeconds }),
        state: "idle",
        pausedByUser: false,
        offsetSeconds: 0,
        startedAt: null,
        pipeline: null,
        connection: null,
        player: null,
        playerListener: null,
      };
      sessions.set(guildId, session);
    }
    return session;
  }

  function resolveYouTube(parsed) {
    return resolveYoutubeTrack(parsed, {
      ytdlpPath,
      spawnImpl: options.spawnImpl,
      timeoutMs: options.lookupTimeoutMs,
      maxDurationSeconds,
    });
  }

  function elapsedSeconds(session) {
    if (session.state === "playing" && session.startedAt !== null) {
      return session.offsetSeconds + Math.max(0, (now() - session.startedAt) / 1000);
    }
    return session.offsetSeconds;
  }

  function stopPipeline(session) {
    if (!session.pipeline) return;
    const pipeline = session.pipeline;
    session.pipeline = null;
    try {
      pipeline.kill();
    } catch {
      // Ignore kill failures on an already-exited pipeline.
    }
  }

  function detachPlayerListener(session) {
    if (session.player && session.playerListener) {
      try {
        session.player.off?.("stateChange", session.playerListener);
        session.player.removeListener?.("stateChange", session.playerListener);
      } catch {
        // Ignore listener removal failures.
      }
    }
    session.playerListener = null;
  }

  function attachPlayer(guildId, session, connection) {
    const player = voice.getPlayer(guildId, connection);
    if (session.player !== player) {
      detachPlayerListener(session);
      session.player = player;
      session.playerListener = (oldState, newState) => {
        if (newState?.status !== AudioPlayerStatus.Idle) return;
        // Only natural end of a music track advances the queue. TTS takes over
        // the shared player while state is "ducked"; pause/skip/stop set their
        // own state before stopping the stream.
        if (session.state !== "playing") return;
        session.state = "idle";
        session.pausedByUser = false;
        session.offsetSeconds = 0;
        session.startedAt = null;
        stopPipeline(session);
        session.queue.setCurrent(null);
        void playNext(guildId, session).catch((error) => {
          console.error("[Lumi Music] Next track failed:", error?.code ?? "error");
        });
      };
      player.on?.("stateChange", session.playerListener);
    }
    return player;
  }

  async function startTrack(guildId, session, startSeconds) {
    const track = session.queue.current;
    if (!track) {
      session.state = "idle";
      return;
    }
    if (!session.connection) {
      throw new MusicError("not_connected", "I'm not connected to a voice channel.");
    }

    const offset = Math.max(0, Math.floor(Number(startSeconds) || 0));

    // Never take the shared player while TTS is using it: stay deferred as
    // "ducked" and let the speech-end hook start the track.
    if (voice.isSpeaking(guildId)) {
      stopPipeline(session);
      session.offsetSeconds = offset;
      session.startedAt = null;
      session.state = "ducked";
      return;
    }

    const player = attachPlayer(guildId, session, session.connection);
    stopPipeline(session);

    const pipeline = startAudioPipeline(track, {
      startSeconds: offset,
      ytdlpPath,
      ffmpegPath,
      spawnImpl: options.spawnImpl,
      onFailure: (reason) => {
        console.warn(`[Lumi Music] Stream failed (${reason}) for guild ${guildId}.`);
      },
    });
    session.pipeline = pipeline;

    const resource = createAudioResource(pipeline.stream, {
      inputType: StreamType.Raw,
    });

    session.offsetSeconds = offset;
    session.startedAt = now();
    session.state = "playing";
    player.play(resource);
  }

  // Start the first queued track when nothing is loaded.
  async function playNext(guildId, session) {
    if (session.queue.current) return false;
    if (session.state !== "idle") return false;
    const next = session.queue.shift();
    if (!next) return false;
    session.queue.setCurrent(next);
    session.offsetSeconds = 0;
    session.pausedByUser = false;
    await startTrack(guildId, session, 0);
    return true;
  }

  function duckForSpeech(guildId) {
    const session = sessions.get(guildId);
    if (!session) return;
    if (session.state === "playing") {
      session.offsetSeconds = elapsedSeconds(session);
      session.startedAt = null;
      session.state = "ducked";
      stopPipeline(session);
    } else if (session.state === "paused") {
      // TTS takes the shared player; stay paused for the user afterwards.
      session.state = "ducked";
    }
  }

  function resumeAfterSpeech(guildId) {
    const session = sessions.get(guildId);
    if (!session || session.state !== "ducked") return;
    if (session.pausedByUser || !session.queue.current) {
      session.state = session.queue.current ? "paused" : "idle";
      return;
    }
    void startTrack(guildId, session, session.offsetSeconds).catch((error) => {
      console.error("[Lumi Music] Resume failed:", error?.code ?? "error");
      session.state = "idle";
    });
  }

  function clearGuild(guildId) {
    const session = sessions.get(guildId);
    if (!session) return;

    const wasPlaying = session.state === "playing";
    session.state = "idle";
    session.pausedByUser = false;
    session.offsetSeconds = 0;
    session.startedAt = null;
    stopPipeline(session);
    session.queue.clear();

    if (wasPlaying && session.player) {
      try {
        session.player.stop(true);
      } catch {
        // Ignore stop failures.
      }
    }
    detachPlayerListener(session);
    session.player = null;
    session.connection = null;
    sessions.delete(guildId);
  }

  // Joins the caller's channel or reuses it. Switching channels destroys the
  // old connection, which clears the guild session through the cleanup hook,
  // so always return the live session object.
  async function ensureJoined(message, session) {
    try {
      const result = await voice.ensureConnection(message);
      const connection = result?.connection ?? result;
      const liveSession = sessions.get(message.guild.id) ?? getSession(message.guild.id);
      liveSession.connection = connection;
      return liveSession;
    } catch (error) {
      if (error?.userFacing) {
        throw new MusicError("voice_unavailable", error.message);
      }
      console.error("[Lumi Music] Voice join failed:", error?.name ?? "Error");
      throw new MusicError(
        "voice_unavailable",
        "I couldn't connect to that voice channel. Check my permissions and try again.",
      );
    }
  }

  function requesterName(message) {
    return sanitizeDisplayText(message?.author?.username ?? "someone", 40) || "someone";
  }

  async function playCommand(message, argument) {
    const guildId = message.guild.id;
    let session = getSession(guildId);

    if (!argument) {
      throw new MusicError("usage", "Usage: `!lumi play <YouTube URL or search>`.");
    }

    const parsed = parseYouTubeInput(argument);
    if (parsed.kind === "invalid") {
      if (isSpotifyUrl(argument)) {
        throw new MusicError(
          "spotify_link",
          "That's a Spotify link — use `!lumi spotify <link>` and I'll match it to YouTube audio.",
        );
      }
      throw new MusicError("invalid_input", invalidYoutubeMessage(parsed));
    }

    const limit = rateLimiter.consume(guildId);
    if (!limit.allowed) {
      throw new MusicError(
        "rate_limited",
        `Slow down a little — too many music requests. Try again in ${limit.retryAfterSeconds}s.`,
      );
    }

    if (session.queue.remaining <= 0) {
      throw new MusicError("queue_full", `The queue is full (${maxQueueLength} tracks max).`);
    }

    const canonical = canonicalYouTubeUrl(parsed);
    if (canonical && session.queue.isDuplicate(canonical)) {
      throw new MusicError("duplicate", "That track is already queued.");
    }

    session = await ensureJoined(message, session);

    const track = await resolveYouTube(parsed);
    const queued = { ...track, requestedBy: requesterName(message) };
    session.queue.add(queued);

    const speaking = voice.isSpeaking(guildId);
    const started = await playNext(guildId, session);
    if (started && speaking) {
      await reply(
        message,
        `Added ${trackLine(queued)} — I'll start playing once I'm done speaking.`,
      );
    } else if (started) {
      await reply(
        message,
        `Now playing ${trackLine(queued)} — requested by ${queued.requestedBy}.`,
      );
    } else {
      await reply(
        message,
        `Added ${trackLine(queued)} to the queue at position ${session.queue.size}.`,
      );
    }
  }

  async function spotifyCommand(message, argument) {
    const guildId = message.guild.id;
    let session = getSession(guildId);

    // Credentials absent: stop cleanly before any voice join, network or lookup.
    if (!isSpotifyConfigured(env)) {
      await reply(message, "Spotify is not configured.");
      return;
    }

    if (!argument) {
      throw new MusicError("usage", "Usage: `!lumi spotify <track URL, playlist URL or search>`.");
    }

    const parsed = parseSpotifyInput(argument);
    if (parsed.kind === "invalid") {
      throw new MusicError(
        "invalid_input",
        "That doesn't look like a Spotify link or a search phrase.",
      );
    }
    if (parsed.kind === "unsupported") {
      throw new MusicError(
        "spotify_unsupported",
        `Spotify ${parsed.type}s aren't supported — use a track, playlist or search.`,
      );
    }

    const limit = rateLimiter.consume(guildId);
    if (!limit.allowed) {
      throw new MusicError(
        "rate_limited",
        `Slow down a little — too many music requests. Try again in ${limit.retryAfterSeconds}s.`,
      );
    }

    session = await ensureJoined(message, session);

    const metadata = await spotify.resolveMetadata(parsed);
    const requester = requesterName(message);
    const added = [];
    let skipped = 0;
    let skippedQueuedOrFull = 0;
    let skippedUnmatched = 0;

    for (const meta of metadata.tracks) {
      if (session.queue.remaining <= 0) {
        skipped += 1;
        skippedQueuedOrFull += 1;
        continue;
      }
      const query = spotify.buildYouTubeQuery(meta);
      try {
        const track = await resolveYouTube({ kind: "search", query });
        const queued = {
          ...track,
          requestedBy: requester,
          spotify: { name: meta.name, artist: meta.artist },
        };
        session.queue.add(queued);
        added.push(queued);
      } catch (error) {
        // One unmatched, duplicate or over-cap entry should not fail the whole playlist.
        skipped += 1;
        if (error instanceof MusicError && (error.code === "duplicate" || error.code === "queue_full")) {
          skippedQueuedOrFull += 1;
        } else {
          skippedUnmatched += 1;
        }
      }
    }

    if (added.length === 0) {
      if (skippedQueuedOrFull === metadata.tracks.length) {
        throw new MusicError(
          "spotify_no_room",
          metadata.tracks.length > 1
            ? "Nothing was added — those Spotify tracks are already queued or the queue is full."
            : "Nothing was added — that Spotify track is already queued or the queue is full.",
        );
      }
      throw new MusicError(
        "no_match",
        metadata.tracks.length > 1
          ? "I couldn't find YouTube audio for those Spotify tracks."
          : "I couldn't find YouTube audio for that Spotify track.",
      );
    }

    const speaking = voice.isSpeaking(guildId);
    const started = await playNext(guildId, session);
    const first = added[0];
    const matchedFrom = (meta) => {
      const artist = meta?.artist ? ` — ${meta.artist}` : "";
      return `${meta?.name ?? first.title}${artist}`;
    };

    if (metadata.kind === "playlist") {
      const playlistName = metadata.name ? ` "${metadata.name}"` : "";
      const lines = [
        `Added ${added.length} of ${metadata.tracks.length} tracks from Spotify playlist${playlistName} as YouTube audio (matched from Spotify metadata).`,
      ];
      if (skipped > 0) {
        const parts = [];
        if (skippedUnmatched > 0) parts.push(`${skippedUnmatched} unmatched`);
        if (skippedQueuedOrFull > 0) parts.push(`${skippedQueuedOrFull} already queued or over the queue cap`);
        lines.push(`Skipped ${skipped} (${parts.join(", ")}).`);
      }
      if (started && speaking) {
        lines.push(`I'll start ${trackLine(first)} once I'm done speaking.`);
      } else if (started) {
        lines.push(`Now playing ${trackLine(first)}.`);
      }
      await reply(message, lines.join(" "));
      return;
    }

    if (started && speaking) {
      await reply(
        message,
        `Added ${trackLine(first)} — YouTube audio, matched from Spotify metadata (${matchedFrom(first.spotify)}). I'll start playing once I'm done speaking.`,
      );
    } else if (started) {
      await reply(
        message,
        `Now playing ${trackLine(first)} — YouTube audio, matched from Spotify metadata (${matchedFrom(first.spotify)}).`,
      );
    } else {
      await reply(
        message,
        `Added ${trackLine(first)} to the queue at position ${session.queue.size} — YouTube audio, matched from Spotify metadata (${matchedFrom(first.spotify)}).`,
      );
    }
  }

  async function pauseCommand(message) {
    const session = sessions.get(message.guild.id);
    const current = session?.queue.current;
    if (!current) {
      await reply(message, "Nothing is playing.");
      return;
    }
    if (session.pausedByUser) {
      await reply(message, `Already paused: ${trackLine(current)}.`);
      return;
    }
    if (session.state === "ducked") {
      session.offsetSeconds = elapsedSeconds(session);
      session.pausedByUser = true;
      await reply(message, `Paused ${trackLine(current)}.`);
      return;
    }
    if (session.state !== "playing") {
      await reply(message, "Nothing is playing.");
      return;
    }
    session.offsetSeconds = elapsedSeconds(session);
    session.startedAt = null;
    session.state = "paused";
    session.pausedByUser = true;
    stopPipeline(session);
    await reply(message, `Paused ${trackLine(current)}.`);
  }

  async function resumeCommand(message) {
    const guildId = message.guild.id;
    const session = sessions.get(guildId);
    const current = session?.queue.current;
    if (!current) {
      await reply(message, "Nothing is playing.");
      return;
    }
    if (session.state === "playing" && !session.pausedByUser) {
      await reply(message, `Already playing: ${trackLine(current)}.`);
      return;
    }
    if (session.state === "ducked" || voice.isSpeaking(guildId)) {
      session.pausedByUser = false;
      if (session.state !== "ducked") session.state = "ducked";
      await reply(message, `I'll resume ${trackLine(current)} once I'm done speaking.`);
      return;
    }
    session.pausedByUser = false;
    await startTrack(guildId, session, session.offsetSeconds);
    await reply(message, `Resuming ${trackLine(current)}.`);
  }

  async function skipCommand(message) {
    const guildId = message.guild.id;
    const session = sessions.get(guildId);
    const current = session?.queue.current;
    if (!current) {
      await reply(message, "Nothing is playing.");
      return;
    }
    session.state = "idle";
    session.pausedByUser = false;
    session.offsetSeconds = 0;
    session.startedAt = null;
    stopPipeline(session);
    session.queue.setCurrent(null);

    const speaking = voice.isSpeaking(guildId);
    const started = await playNext(guildId, session);
    if (started && speaking) {
      await reply(
        message,
        `Skipped ${trackLine(current)}. Next up: ${trackLine(session.queue.current)} — I'll start it once I'm done speaking.`,
      );
    } else if (started) {
      await reply(
        message,
        `Skipped ${trackLine(current)}. Now playing ${trackLine(session.queue.current)}.`,
      );
    } else {
      await reply(message, `Skipped ${trackLine(current)}. The queue is empty.`);
    }
  }

  async function stopCommand(message) {
    const guildId = message.guild.id;
    const session = sessions.get(guildId);
    if (!session || (!session.queue.current && session.queue.size === 0)) {
      await reply(message, "Nothing is playing.");
      return;
    }
    const wasPlaying = session.state === "playing";
    session.state = "idle";
    session.pausedByUser = false;
    session.offsetSeconds = 0;
    session.startedAt = null;
    stopPipeline(session);
    session.queue.clear();
    if (wasPlaying && session.player) {
      try {
        session.player.stop(true);
      } catch {
        // Ignore stop failures.
      }
    }
    await reply(message, "Stopped music and cleared the queue.");
  }

  async function queueCommand(message) {
    const session = sessions.get(message.guild.id);
    if (!session || (!session.queue.current && session.queue.size === 0)) {
      await reply(message, "The queue is empty.");
      return;
    }
    const lines = [];
    if (session.queue.current) {
      const status = session.pausedByUser
        ? " — paused"
        : session.state === "ducked"
          ? " — ducked while I speak"
          : "";
      lines.push(`Now playing: ${trackLine(session.queue.current)}${status}`);
    }
    const upcoming = session.queue.list();
    upcoming.slice(0, MAX_QUEUE_LIST_LINES).forEach((track, index) => {
      lines.push(`${index + 1}. ${trackLine(track)}`);
    });
    if (upcoming.length > MAX_QUEUE_LIST_LINES) {
      lines.push(`…and ${upcoming.length - MAX_QUEUE_LIST_LINES} more.`);
    }
    await reply(message, lines.join("\n"));
  }

  async function handleCommand(message, commandText) {
    const trimmed = String(commandText ?? "").trim();
    const match = COMMAND_PATTERN.exec(trimmed);
    if (!match) return false;

    const action = match[1].toLowerCase();
    const argument = (match[2] ?? "").trim();

    try {
      switch (action) {
        case "play":
          await playCommand(message, argument);
          break;
        case "spotify":
          await spotifyCommand(message, argument);
          break;
        case "pause":
          await pauseCommand(message);
          break;
        case "resume":
          await resumeCommand(message);
          break;
        case "skip":
          await skipCommand(message);
          break;
        case "stop":
          await stopCommand(message);
          break;
        case "queue":
          await queueCommand(message);
          break;
        default:
          return false;
      }
    } catch (error) {
      if (error instanceof MusicError) {
        await reply(message, error.message);
      } else {
        console.error("[Lumi Music] Command failed:", error?.name ?? "Error");
        await reply(message, "Something went wrong while handling music. Please try again.");
      }
    }
    return true;
  }

  const unsubscribeSpeech = voice.onSpeechStateChange(({ guildId, speaking }) => {
    if (speaking) duckForSpeech(guildId);
    else resumeAfterSpeech(guildId);
  });
  const unsubscribeCleanup = voice.onVoiceCleanup(({ guildId }) => {
    clearGuild(guildId);
  });

  return {
    handleCommand,
    clearGuild,
    dispose() {
      unsubscribeSpeech?.();
      unsubscribeCleanup?.();
      for (const guildId of [...sessions.keys()]) clearGuild(guildId);
    },
  };
}
