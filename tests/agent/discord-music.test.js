import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { AudioPlayerStatus } from "@discordjs/voice";
import {
  MusicError,
  createMusicQueue,
  createRateLimiter,
  formatDuration,
  sanitizeDisplayText,
} from "../../apps/discord-bot/src/music/queue.js";
import {
  buildFfmpegStreamArgs,
  buildYtDlpResolveArgs,
  buildYtDlpStreamArgs,
  canonicalYouTubeUrl,
  parseYouTubeInput,
  resolveYoutubeTrack,
  startAudioPipeline,
  trackFromYtDlpJson,
} from "../../apps/discord-bot/src/music/youtube.js";
import {
  createSpotifyClient,
  isSpotifyConfigured,
  isSpotifyUrl,
  parseSpotifyInput,
} from "../../apps/discord-bot/src/music/spotify.js";
import { createMusicController } from "../../apps/discord-bot/src/music/player.js";

const TRACK_A = { id: "dQw4w9WgXcQ", title: "First Song", channel: "Artist One", duration: 200 };
const TRACK_B = { id: "9bZkp7q19f0", title: "Second Song", channel: "Artist Two", duration: 240 };

function createFakePlayer() {
  const player = new EventEmitter();
  player.played = [];
  player.stopCalls = 0;
  player.play = (resource) => {
    player.played.push(resource);
  };
  player.stop = () => {
    player.stopCalls += 1;
  };
  player.finishTrack = () => {
    player.emit(
      "stateChange",
      { status: AudioPlayerStatus.Playing },
      { status: AudioPlayerStatus.Idle },
    );
  };
  return player;
}

function createFakeVoice() {
  let speaking = false;
  const speechListeners = new Set();
  const cleanupListeners = new Set();
  const players = new Map();
  const calls = { ensureConnection: 0, getPlayer: 0 };

  return {
    calls,
    players,
    voice: {
      async ensureConnection(message) {
        calls.ensureConnection += 1;
        if (message.__noVoice) {
          const error = new Error("Join a voice channel first, then ask me to join.");
          error.userFacing = true;
          throw error;
        }
        if (message.__switchChannel) {
          // Switching channels destroys the old connection -> voice cleanup.
          for (const listener of cleanupListeners) listener({ guildId: message.guild.id });
        }
        return { connection: { id: `conn-${message.guild.id}` }, alreadyConnected: false };
      },
      getPlayer(guildId) {
        calls.getPlayer += 1;
        if (!players.has(guildId)) players.set(guildId, createFakePlayer());
        return players.get(guildId);
      },
      isSpeaking() {
        return speaking;
      },
      onSpeechStateChange(listener) {
        speechListeners.add(listener);
        return () => speechListeners.delete(listener);
      },
      onVoiceCleanup(listener) {
        cleanupListeners.add(listener);
        return () => cleanupListeners.delete(listener);
      },
    },
    setSpeaking(guildId, value) {
      speaking = value;
      for (const listener of speechListeners) listener({ guildId, speaking: value });
    },
    fireCleanup(guildId) {
      for (const listener of cleanupListeners) listener({ guildId });
    },
  };
}

function createMessage({ guildId = "guild-1", username = "tester", noVoice = false, switchChannel = false } = {}) {
  const replies = [];
  return {
    replies,
    guild: { id: guildId },
    author: { username },
    __noVoice: noVoice,
    __switchChannel: switchChannel,
    reply: async (text) => {
      replies.push(text);
    },
  };
}

function createSpawnStub({ metadata } = {}) {
  const calls = [];
  const children = [];
  const spawnImpl = (command, args, options) => {
    const record = { command, args, options };
    calls.push(record);
    const isFfmpeg = /ffmpeg/i.test(String(command));
    const child = new EventEmitter();
    child.command = command;
    child.args = args;
    child.killed = false;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      child.killed = true;
    };
    children.push(child);

    if (!isFfmpeg && args.includes("--dump-single-json")) {
      const target = args[args.length - 1];
      process.nextTick(() => {
        const result = metadata ? metadata(target, args) : TRACK_A;
        if (result === "hang") return;
        if (result === "spawn-error") {
          child.emit("error", new Error("ENOENT"));
          return;
        }
        if (result === "invalid-json") {
          child.stdout.write("{not json");
          child.stdout.end();
          child.emit("close", 0);
          return;
        }
        if (result && Number.isInteger(result.exitCode)) {
          child.emit("close", result.exitCode);
          return;
        }
        const payload = result?.json ?? result;
        child.stdout.write(JSON.stringify(payload));
        child.stdout.end();
        child.emit("close", 0);
      });
    }

    return child;
  };
  return { spawnImpl, calls, children };
}

function createHarness({ metadata, env = {}, voice, ...overrides } = {}) {
  let clock = 1_000_000;
  const now = () => clock;
  const spawn = createSpawnStub({ metadata });
  const fakeVoice = voice ?? createFakeVoice();
  const controller = createMusicController({
    voice: fakeVoice.voice,
    env,
    now,
    spawnImpl: spawn.spawnImpl,
    ytdlpPath: "C:\\fake\\yt-dlp.exe",
    ffmpegPath: "C:\\fake\\ffmpeg.exe",
    ...overrides,
  });
  return {
    controller,
    voice: fakeVoice,
    spawnCalls: spawn.calls,
    children: spawn.children,
    advance(ms) {
      clock += ms;
    },
    metadataCalls() {
      return spawn.calls.filter((call) => call.args.includes("--dump-single-json"));
    },
    ffmpegCalls() {
      return spawn.calls.filter((call) => /ffmpeg/i.test(String(call.command)));
    },
    streamCalls() {
      return spawn.calls.filter((call) =>
        /yt-dlp/i.test(String(call.command)) && !call.args.includes("--dump-single-json"));
    },
  };
}

function jsonResponse(body, { status = 200 } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("YouTube input parsing accepts URLs and searches, rejects unsafe links", () => {
  assert.deepEqual(parseYouTubeInput("never gonna give you up"), {
    kind: "search",
    query: "never gonna give you up",
  });
  assert.equal(parseYouTubeInput("https://www.youtube.com/watch?v=dQw4w9WgXcQ").kind, "url");
  assert.equal(parseYouTubeInput("https://youtu.be/dQw4w9WgXcQ").kind, "url");
  assert.equal(parseYouTubeInput("https://music.youtube.com/watch?v=dQw4w9WgXcQ").kind, "url");

  assert.equal(parseYouTubeInput("https://user:pass@www.youtube.com/watch?v=dQw4w9WgXcQ").reason, "credentials");
  assert.equal(parseYouTubeInput("file:///C:/secret.mp3").reason, "scheme");
  assert.equal(parseYouTubeInput("ftp://youtube.com/watch?v=dQw4w9WgXcQ").reason, "scheme");
  assert.equal(parseYouTubeInput("https://example.com/watch?v=dQw4w9WgXcQ").reason, "host");
  assert.equal(parseYouTubeInput("   ").reason, "empty");
  assert.equal(parseYouTubeInput("https://www.youtube.com/playlist?list=PL1234567890").reason, "playlist");
  assert.equal(parseYouTubeInput("https://www.youtube.com/channel/UC1234567890").reason, "video");
  assert.equal(parseYouTubeInput("https://www.youtube.com/@somechannel").reason, "video");
  assert.equal(parseYouTubeInput("https://www.youtube.com/watch?v=short").reason, "video");
  assert.equal(parseYouTubeInput("https://www.youtube.com/shorts/dQw4w9WgXcQ").kind, "url");
  assert.equal(parseYouTubeInput("https://www.youtube.com/embed/dQw4w9WgXcQ").kind, "url");
  assert.equal(parseYouTubeInput("https://www.youtube.com/v/dQw4w9WgXcQ").kind, "url");
  assert.equal(parseYouTubeInput("https://www.youtube.com/live/dQw4w9WgXcQ").kind, "url");
  assert.equal(parseYouTubeInput("https://www.youtube.com/watch/?v=dQw4w9WgXcQ").kind, "url");
  assert.equal(parseYouTubeInput("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123").kind, "url");
  assert.equal(
    canonicalYouTubeUrl(parseYouTubeInput("https://www.youtube.com/shorts/dQw4w9WgXcQ")),
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  );
  assert.equal(
    canonicalYouTubeUrl(parseYouTubeInput("https://www.youtube.com/embed/dQw4w9WgXcQ")),
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  );

  const long = parseYouTubeInput(`search ${"x".repeat(400)}`);
  assert.equal(long.kind, "search");
  assert.ok(long.query.length <= 200);

  assert.equal(canonicalYouTubeUrl(parseYouTubeInput("https://youtu.be/dQw4w9WgXcQ")), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(canonicalYouTubeUrl(parseYouTubeInput("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10")), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(canonicalYouTubeUrl(parseYouTubeInput("just a search")), null);
});

test("yt-dlp and ffmpeg argument lists never use a shell or cookies", () => {
  const resolveArgs = buildYtDlpResolveArgs({ kind: "search", query: "song name" });
  assert.ok(resolveArgs.includes("--no-playlist"));
  assert.ok(resolveArgs.includes("--dump-single-json"));
  assert.ok(resolveArgs.includes("--no-config"));
  assert.equal(resolveArgs.at(-1), "ytsearch1:song name");
  assert.ok(!resolveArgs.some((arg) => /cookie/i.test(arg)));

  const streamArgs = buildYtDlpStreamArgs("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(streamArgs.at(-1), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.ok(streamArgs.includes("bestaudio/best"));
  assert.ok(!streamArgs.some((arg) => /cookie/i.test(arg)));

  const ffmpegArgs = buildFfmpegStreamArgs({ startSeconds: 0 });
  assert.ok(ffmpegArgs.includes("s16le"));
  assert.ok(ffmpegArgs.includes("48000"));
  assert.ok(ffmpegArgs.at(-1) === "pipe:1");
  assert.ok(!ffmpegArgs.includes("-ss"));

  const seekArgs = buildFfmpegStreamArgs({ startSeconds: 12.9 });
  const seekIndex = seekArgs.indexOf("-ss");
  assert.ok(seekIndex > seekArgs.indexOf("-i"));
  assert.equal(seekArgs[seekIndex + 1], "12");
});

test("resolveYoutubeTrack uses a stubbed yt-dlp process and sanitizes metadata", async () => {
  const spawn = createSpawnStub({
    metadata: () => ({
      id: "dQw4w9WgXcQ",
      title: "Hello @everyone <@123456> world\u0007",
      channel: "Artist",
      duration: 123.4,
    }),
  });

  const track = await resolveYoutubeTrack({ kind: "search", query: "hello world" }, {
    spawnImpl: spawn.spawnImpl,
    ytdlpPath: "C:\\fake\\yt-dlp.exe",
    maxDurationSeconds: 1800,
  });

  assert.deepEqual(track, {
    id: "dQw4w9WgXcQ",
    source: "youtube",
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    title: "Hello world",
    artist: "Artist",
    durationSeconds: 123,
  });
  assert.equal(spawn.calls.length, 1);
  assert.equal(spawn.calls[0].options.shell, false);
  assert.equal(spawn.calls[0].args.at(-1), "ytsearch1:hello world");
});

test("resolveYoutubeTrack rejects long, live, unknown and failed lookups", async () => {
  const resolveWith = (payload, extra = {}) => resolveYoutubeTrack(
    { kind: "search", query: "x" },
    { spawnImpl: createSpawnStub({ metadata: () => payload }).spawnImpl, ytdlpPath: "yt-dlp.exe", maxDurationSeconds: 1800, ...extra },
  );

  await assert.rejects(resolveWith({ ...TRACK_A, duration: 4000 }), (error) => error instanceof MusicError && error.code === "too_long");
  await assert.rejects(resolveWith({ ...TRACK_A, is_live: true }), (error) => error.code === "live_unsupported");
  await assert.rejects(resolveWith({ ...TRACK_A, duration: null }), (error) => error.code === "duration_unknown");
  await assert.rejects(resolveWith({ ...TRACK_A, id: "bad id" }), (error) => error.code === "not_found");
  await assert.rejects(resolveWith("invalid-json"), (error) => error.code === "ytdlp_invalid");
  await assert.rejects(resolveWith({ exitCode: 1 }), (error) => error.code === "ytdlp_failed");
  await assert.rejects(resolveWith("spawn-error"), (error) => error.code === "ytdlp_unavailable");

  const hangSpawn = createSpawnStub({ metadata: () => "hang" });
  await assert.rejects(
    resolveYoutubeTrack({ kind: "search", query: "x" }, {
      spawnImpl: hangSpawn.spawnImpl,
      ytdlpPath: "yt-dlp.exe",
      timeoutMs: 15,
    }),
    (error) => error.code === "ytdlp_timeout",
  );
  assert.equal(hangSpawn.children[0].killed, true);

  const bigSpawn = createSpawnStub({ metadata: () => ({ ...TRACK_A, title: "x".repeat(5000) }) });
  await assert.rejects(
    resolveYoutubeTrack({ kind: "search", query: "x" }, {
      spawnImpl: bigSpawn.spawnImpl,
      ytdlpPath: "yt-dlp.exe",
      maxOutputBytes: 256,
    }),
    (error) => error.code === "ytdlp_output_too_large",
  );
});

test("trackFromYtDlpJson handles search entry lists", () => {
  const track = trackFromYtDlpJson(JSON.stringify({ entries: [{ id: "9bZkp7q19f0", title: "B", uploader: "Up", duration: 60 }] }), { maxDurationSeconds: 100 });
  assert.equal(track.url, "https://www.youtube.com/watch?v=9bZkp7q19f0");
  assert.equal(track.artist, "Up");
});

test("audio pipeline spawns yt-dlp into ffmpeg without a shell and stops both", () => {
  const spawn = createSpawnStub();
  const pipeline = startAudioPipeline(
    { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
    { spawnImpl: spawn.spawnImpl, ytdlpPath: "C:\\fake\\yt-dlp.exe", ffmpegPath: "C:\\fake\\ffmpeg.exe", startSeconds: 5 },
  );

  assert.equal(spawn.calls.length, 2);
  assert.ok(spawn.calls.every((call) => call.options.shell === false));
  assert.ok(spawn.calls.every((call) => !call.args.some((arg) => /cookie/i.test(arg))));
  assert.ok(spawn.calls[1].args.includes("-ss"));
  assert.equal(spawn.calls[1].args[spawn.calls[1].args.indexOf("-ss") + 1], "5");

  pipeline.kill();
  assert.ok(spawn.children.every((child) => child.killed === true));
  pipeline.kill();
  assert.equal(spawn.children.length, 2);
});

test("guild queue enforces FIFO order, caps, duplicates and duration", () => {
  const queue = createMusicQueue({ maxLength: 3, maxDurationSeconds: 300 });
  const track = (id, duration = 100) => ({ url: `https://www.youtube.com/watch?v=${id}`, durationSeconds: duration });

  assert.equal(queue.remaining, 3);
  assert.equal(queue.add(track("AAAAAAAAAAA")), 1);
  assert.equal(queue.remaining, 2);
  assert.equal(queue.add(track("BBBBBBBBBBB")), 2);
  assert.equal(queue.add(track("CCCCCCCCCCC")), 3);
  assert.equal(queue.remaining, 0);
  assert.throws(() => queue.add(track("DDDDDDDDDDD")), (error) => error.code === "queue_full");
  assert.throws(() => queue.add(track("AAAAAAAAAAA")), (error) => error.code === "duplicate");
  assert.throws(() => queue.add(track("EEEEEEEEEEE", 301)), (error) => error.code === "too_long");

  queue.setCurrent(queue.shift());
  assert.equal(queue.current.url, "https://www.youtube.com/watch?v=AAAAAAAAAAA");
  assert.equal(queue.remaining, 0);
  assert.throws(() => queue.add(track("AAAAAAAAAAA")), (error) => error.code === "duplicate");
  assert.throws(() => queue.add(track("GGGGGGGGGGG")), (error) => error.code === "queue_full");

  assert.equal(queue.removeAt(0).url, "https://www.youtube.com/watch?v=BBBBBBBBBBB");
  assert.equal(queue.remaining, 1);
  assert.equal(queue.add(track("FFFFFFFFFFF")), 2);
  assert.equal(queue.shift().url, "https://www.youtube.com/watch?v=CCCCCCCCCCC");
  assert.equal(queue.shift().url, "https://www.youtube.com/watch?v=FFFFFFFFFFF");
  assert.equal(queue.shift(), null);
  assert.equal(queue.removeAt(5), null);
  queue.add(track("HHHHHHHHHHH"));
  assert.equal(queue.removeAt(0).url, "https://www.youtube.com/watch?v=HHHHHHHHHHH");
  queue.clear();
  assert.equal(queue.current, null);
  assert.equal(queue.size, 0);
});

test("rate limiter, display sanitizing and duration formatting behave", () => {
  let clock = 0;
  const limiter = createRateLimiter({ limit: 2, windowMs: 60_000, now: () => clock });
  assert.equal(limiter.consume("g1").allowed, true);
  clock = 1000;
  assert.equal(limiter.consume("g1").allowed, true);
  const blocked = limiter.consume("g1");
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 59);
  assert.equal(limiter.consume("g2").allowed, true);
  clock = 61_000;
  assert.equal(limiter.consume("g1").allowed, true);

  assert.equal(sanitizeDisplayText("  @everyone hi <@42> <@&7> there  "), "hi there");
  assert.equal(formatDuration(0), "0:00");
  assert.equal(formatDuration(65), "1:05");
  assert.equal(formatDuration(3661), "1:01:01");
});

test("Spotify input parsing and configuration checks", () => {
  assert.deepEqual(parseSpotifyInput("https://open.spotify.com/track/1234567890abcdefghijkl"), { kind: "track", id: "1234567890abcdefghijkl" });
  assert.deepEqual(parseSpotifyInput("https://open.spotify.com/intl-en/track/1234567890abcdefghijkl?si=abc"), { kind: "track", id: "1234567890abcdefghijkl" });
  assert.deepEqual(parseSpotifyInput("https://open.spotify.com/playlist/1234567890abcdefghijkl"), { kind: "playlist", id: "1234567890abcdefghijkl" });
  assert.deepEqual(parseSpotifyInput("spotify:track:1234567890abcdefghijkl"), { kind: "track", id: "1234567890abcdefghijkl" });
  assert.deepEqual(parseSpotifyInput("lofi beats"), { kind: "search", query: "lofi beats" });
  assert.equal(parseSpotifyInput("https://open.spotify.com/album/1234567890abcdefghijkl").kind, "unsupported");
  assert.equal(parseSpotifyInput("https://open.spotify.com/artist/1234567890abcdefghijkl").kind, "unsupported");
  assert.equal(parseSpotifyInput("https://user:pw@open.spotify.com/track/1234567890abcdefghijkl").reason, "credentials");
  assert.equal(parseSpotifyInput("https://open.spotify.com/track/short").reason, "id");
  assert.equal(parseSpotifyInput("https://example.com/track/1234567890abcdefghijkl").reason, "host");

  assert.equal(isSpotifyConfigured({}), false);
  assert.equal(isSpotifyConfigured({ SPOTIFY_CLIENT_ID: "id" }), false);
  assert.equal(isSpotifyConfigured({ SPOTIFY_CLIENT_ID: "id", SPOTIFY_CLIENT_SECRET: "secret" }), true);
  assert.equal(isSpotifyUrl("https://open.spotify.com/track/1234567890abcdefghijkl"), true);
  assert.equal(isSpotifyUrl("https://youtube.com/watch?v=dQw4w9WgXcQ"), false);
});

test("Spotify client uses client credentials, caches the token and never exposes secrets", async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    if (url === "https://accounts.spotify.com/api/token") {
      assert.equal(options.method, "POST");
      assert.equal(options.body, "grant_type=client_credentials");
      assert.match(options.headers.Authorization, /^Basic /);
      return jsonResponse({ access_token: "stub-token-123", expires_in: 3600 });
    }
    if (url.endsWith("/tracks/1234567890abcdefghijkl")) {
      assert.equal(options.headers.Authorization, "Bearer stub-token-123");
      return jsonResponse({ name: "Song Name", artists: [{ name: "Artist A" }, { name: "Artist B" }] });
    }
    if (url.includes("/search?")) {
      assert.match(url, /q=lofi%20beats/);
      return jsonResponse({ tracks: { items: [{ name: "Found", artists: [{ name: "Somebody" }] }] } });
    }
    if (url.endsWith("/tracks/401retry1234567890abcd")) {
      return jsonResponse({ error: "expired" }, { status: 401 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  let clock = 0;
  const client = createSpotifyClient({
    env: { SPOTIFY_CLIENT_ID: "client-id", SPOTIFY_CLIENT_SECRET: "super-secret-value" },
    fetchImpl,
    now: () => clock,
  });

  const track = await client.resolveMetadata(parseSpotifyInput("https://open.spotify.com/track/1234567890abcdefghijkl"));
  assert.deepEqual(track, { kind: "track", tracks: [{ name: "Song Name", artist: "Artist A, Artist B" }] });
  assert.equal(client.buildYouTubeQuery(track.tracks[0]), "Song Name Artist A, Artist B audio");

  const search = await client.resolveMetadata(parseSpotifyInput("lofi beats"));
  assert.deepEqual(search.tracks, [{ name: "Found", artist: "Somebody" }]);

  // Token was cached: only the first call hit the token endpoint.
  assert.equal(requests.filter((r) => r.url.includes("accounts.spotify.com")).length, 1);

  // A 401 refreshes the token once.
  await assert.rejects(
    client.resolveMetadata({ kind: "track", id: "401retry1234567890abcd" }),
    (error) => error.code === "spotify_request_failed",
  );
  assert.equal(requests.filter((r) => r.url.includes("accounts.spotify.com")).length, 2);

  const serialized = JSON.stringify(requests.map((r) => r.options.body ?? "")) + JSON.stringify(requests.map((r) => r.url));
  const tokenLeaks = requests.filter((r) => r.url.includes("super-secret-value") || r.url.includes("stub-token-123"));
  assert.equal(tokenLeaks.length, 0);
  assert.ok(!serialized.includes("super-secret-value"));
});

test("Spotify playlist metadata is capped and skips unreadable entries", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("accounts.spotify.com")) return jsonResponse({ access_token: "t", expires_in: 3600 });
    if (url.includes("/playlists/")) {
      assert.match(url, /limit=2/);
      return jsonResponse({
        name: "Chill Mix",
        items: [
          { track: { name: "One", artists: [{ name: "A" }] } },
          { track: null },
          { track: { name: "Two", artists: [{ name: "B" }] } },
          { track: { name: "Three", artists: [{ name: "C" }] } },
        ],
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const client = createSpotifyClient({
    env: { SPOTIFY_CLIENT_ID: "id", SPOTIFY_CLIENT_SECRET: "secret" },
    fetchImpl,
    maxPlaylistTracks: 2,
  });
  const playlist = await client.resolveMetadata(parseSpotifyInput("https://open.spotify.com/playlist/1234567890abcdefghijkl"));
  assert.equal(playlist.kind, "playlist");
  assert.equal(playlist.name, "Chill Mix");
  assert.deepEqual(playlist.tracks.map((t) => t.name), ["One", "Two"]);
});

test("Spotify command reports not configured without any network or yt-dlp call", async () => {
  let fetchCalls = 0;
  const harness = createHarness({
    env: {},
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error("fetch must not be called");
    },
  });
  const message = createMessage();
  const handled = await harness.controller.handleCommand(
    message,
    "spotify https://open.spotify.com/track/1234567890abcdefghijkl",
  );

  assert.equal(handled, true);
  assert.deepEqual(message.replies, ["Spotify is not configured."]);
  assert.equal(fetchCalls, 0);
  assert.equal(harness.spawnCalls.length, 0);
  assert.equal(harness.voice.calls.ensureConnection, 0);
  harness.controller.dispose();
});

test("play command joins voice, resolves via stubbed yt-dlp and starts playback", async () => {
  const harness = createHarness({
    metadata: (target) => (target.includes("second") ? TRACK_B : TRACK_A),
  });
  const message = createMessage({ username: "alice" });

  assert.equal(await harness.controller.handleCommand(message, "not-a-command"), false);

  await harness.controller.handleCommand(message, "play first song");
  assert.equal(harness.voice.calls.ensureConnection, 1);
  assert.equal(harness.metadataCalls().length, 1);
  assert.equal(harness.metadataCalls()[0].args.at(-1), "ytsearch1:first song");
  assert.equal(harness.ffmpegCalls().length, 1);
  assert.match(message.replies[0], /Now playing \*\*First Song\*\* — Artist One \(3:20\) — requested by alice\./);
  assert.equal(harness.children.every((child) => child.killed === false), true);

  const player = harness.voice.players.get("guild-1");
  assert.equal(player.played.length, 1);
  harness.controller.dispose();
});

test("play rejects missing args, bad links, spotify links, duplicates and missing voice", async () => {
  const harness = createHarness();
  const message = createMessage();

  await harness.controller.handleCommand(message, "play");
  assert.match(message.replies.at(-1), /Usage: `!lumi play/);

  await harness.controller.handleCommand(message, "play https://user:pass@youtube.com/watch?v=dQw4w9WgXcQ");
  assert.match(message.replies.at(-1), /username or password/);

  await harness.controller.handleCommand(message, "play https://example.com/song");
  assert.match(message.replies.at(-1), /only play YouTube links/);

  await harness.controller.handleCommand(message, "play https://open.spotify.com/track/1234567890abcdefghijkl");
  assert.match(message.replies.at(-1), /!lumi spotify/);
  assert.equal(harness.metadataCalls().length, 0);

  const noVoice = createMessage({ noVoice: true });
  await harness.controller.handleCommand(noVoice, "play first song");
  assert.match(noVoice.replies.at(-1), /Join a voice channel first/);
  assert.equal(harness.metadataCalls().length, 0);

  await harness.controller.handleCommand(message, "play https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.match(message.replies.at(-1), /Now playing/);
  assert.equal(harness.metadataCalls().length, 1);

  // Duplicate link is rejected before another yt-dlp lookup.
  await harness.controller.handleCommand(message, "play https://youtu.be/dQw4w9WgXcQ");
  assert.match(message.replies.at(-1), /already queued/);
  assert.equal(harness.metadataCalls().length, 1);

  // Duplicate found after resolving a search phrase.
  await harness.controller.handleCommand(message, "play dQw4w9WgXcQ");
  assert.match(message.replies.at(-1), /already queued/);
  assert.equal(harness.metadataCalls().length, 2);
  harness.controller.dispose();
});

test("queue order, skip, stop and queue listing work across guilds", async () => {
  const byQuery = {
    "ytsearch1:alpha": TRACK_A,
    "ytsearch1:beta": TRACK_B,
    "ytsearch1:gamma": { id: "AAAAAAAAAAA", title: "Third Song", channel: "Artist Three", duration: 90 },
  };
  const harness = createHarness({ metadata: (target) => byQuery[target] ?? TRACK_A });
  const message = createMessage();

  await harness.controller.handleCommand(message, "play alpha");
  await harness.controller.handleCommand(message, "play beta");
  assert.match(message.replies.at(-1), /Added \*\*Second Song\*\* .*position 1\./);
  await harness.controller.handleCommand(message, "play gamma");
  assert.match(message.replies.at(-1), /position 2\./);

  await harness.controller.handleCommand(message, "queue");
  assert.match(message.replies.at(-1), /Now playing: \*\*First Song\*\*/);
  assert.match(message.replies.at(-1), /1\. \*\*Second Song\*\*/);
  assert.match(message.replies.at(-1), /2\. \*\*Third Song\*\*/);

  await harness.controller.handleCommand(message, "skip");
  assert.match(message.replies.at(-1), /Skipped \*\*First Song\*\*.*Now playing \*\*Second Song\*\*/);
  assert.equal(harness.ffmpegCalls().length, 2);

  // Natural end of a track advances to the next one.
  const player = harness.voice.players.get("guild-1");
  player.finishTrack();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.ffmpegCalls().length, 3);

  await harness.controller.handleCommand(message, "stop");
  assert.equal(player.stopCalls, 1);
  assert.match(message.replies.at(-1), /Stopped music and cleared the queue\./);

  await harness.controller.handleCommand(message, "queue");
  assert.equal(message.replies.at(-1), "The queue is empty.");
  harness.controller.dispose();
});

test("queue cap and skip to empty are enforced", async () => {
  const sequence = [
    TRACK_A,
    TRACK_B,
    { id: "ZZZZZZZZZZZ", title: "Third", channel: "C", duration: 100 },
  ];
  let index = 0;
  const harness = createHarness({
    metadata: () => sequence[Math.min(index++, sequence.length - 1)],
    maxQueueLength: 2,
    rateLimit: 10,
  });
  const message = createMessage();

  await harness.controller.handleCommand(message, "play one");
  await harness.controller.handleCommand(message, "play two");
  assert.match(message.replies.at(-1), /Added \*\*Second Song\*\*/);
  await harness.controller.handleCommand(message, "play three");
  assert.match(message.replies.at(-1), /queue is full \(2 tracks max\)/);
  assert.equal(harness.metadataCalls().length, 2);

  await harness.controller.handleCommand(message, "skip");
  assert.match(message.replies.at(-1), /Now playing \*\*Second Song\*\*/);
  await harness.controller.handleCommand(message, "skip");
  assert.match(message.replies.at(-1), /Skipped \*\*Second Song\*\*.*The queue is empty\./);
  harness.controller.dispose();
});

test("per-guild rate limit rejects bursts without another lookup", async () => {
  const harness = createHarness({ rateLimit: 2, rateWindowMs: 60_000 });
  const message = createMessage();

  await harness.controller.handleCommand(message, "play one");
  await harness.controller.handleCommand(message, "play two");
  await harness.controller.handleCommand(message, "play three");
  assert.match(message.replies.at(-1), /Slow down a little/);
  assert.equal(harness.metadataCalls().length, 2);

  // Another guild has its own budget.
  const otherGuild = createMessage({ guildId: "guild-2" });
  await harness.controller.handleCommand(otherGuild, "play one");
  assert.match(otherGuild.replies.at(-1), /Now playing|Added/);
  harness.controller.dispose();
});

test("speech ducks music and resumes at the saved offset", async () => {
  const harness = createHarness();
  const message = createMessage();
  await harness.controller.handleCommand(message, "play first song");
  assert.equal(harness.ffmpegCalls().length, 1);
  assert.equal(harness.streamCalls().length, 1);

  const player = harness.voice.players.get("guild-1");
  const pipelineChildren = harness.children.slice(-2);
  harness.advance(10_000);

  harness.voice.setSpeaking("guild-1", true);
  assert.ok(pipelineChildren.every((child) => child.killed === true));
  assert.equal(player.stopCalls, 0);
  assert.equal(harness.ffmpegCalls().length, 1);

  // TTS uses the shared player; its Idle transition must not advance the queue.
  player.finishTrack();
  assert.equal(harness.ffmpegCalls().length, 1);

  await harness.controller.handleCommand(message, "queue");
  assert.match(message.replies.at(-1), /ducked while I speak/);

  harness.advance(3_000);
  harness.voice.setSpeaking("guild-1", false);
  assert.equal(harness.ffmpegCalls().length, 2);
  assert.equal(harness.streamCalls().length, 2);
  const resumeArgs = harness.ffmpegCalls()[1].args;
  assert.equal(resumeArgs[resumeArgs.indexOf("-ss") + 1], "10");
  assert.equal(player.played.length, 2);
  harness.controller.dispose();
});

test("user pause survives a speech interruption and resumes at the paused offset", async () => {
  const harness = createHarness();
  const message = createMessage();
  await harness.controller.handleCommand(message, "play first song");
  const player = harness.voice.players.get("guild-1");

  harness.advance(5_000);
  await harness.controller.handleCommand(message, "pause");
  assert.match(message.replies.at(-1), /Paused \*\*First Song\*\*/);
  assert.equal(harness.ffmpegCalls().length, 1);

  harness.voice.setSpeaking("guild-1", true);
  harness.voice.setSpeaking("guild-1", false);
  assert.equal(harness.ffmpegCalls().length, 1);
  await harness.controller.handleCommand(message, "queue");
  assert.match(message.replies.at(-1), /— paused/);

  await harness.controller.handleCommand(message, "resume");
  assert.match(message.replies.at(-1), /Resuming \*\*First Song\*\*/);
  assert.equal(harness.ffmpegCalls().length, 2);
  const args = harness.ffmpegCalls()[1].args;
  assert.equal(args[args.indexOf("-ss") + 1], "5");
  assert.equal(player.played.length, 2);

  await harness.controller.handleCommand(message, "resume");
  assert.match(message.replies.at(-1), /Already playing/);

  // Stop while ducked must not stop the shared player used by TTS.
  harness.voice.setSpeaking("guild-1", true);
  await harness.controller.handleCommand(message, "stop");
  assert.equal(player.stopCalls, 0);
  harness.controller.dispose();
});

test("voice cleanup (leave) clears the guild queue and stops its streams", async () => {
  const harness = createHarness();
  const message = createMessage();
  await harness.controller.handleCommand(message, "play first song");
  const children = harness.children.slice(-2);

  harness.voice.fireCleanup("guild-1");
  assert.ok(children.every((child) => child.killed === true));

  await harness.controller.handleCommand(message, "queue");
  assert.equal(message.replies.at(-1), "The queue is empty.");
  harness.controller.dispose();
});

test("spotify command resolves metadata to YouTube audio with stubbed HTTP", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("accounts.spotify.com")) {
      return jsonResponse({ access_token: "token-xyz-secret", expires_in: 3600 });
    }
    if (url.endsWith("/tracks/1234567890abcdefghijkl")) {
      return jsonResponse({ name: "Blue Song", artists: [{ name: "Cool Artist" }] });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const harness = createHarness({
    env: { SPOTIFY_CLIENT_ID: "cid", SPOTIFY_CLIENT_SECRET: "csecret-value" },
    fetchImpl,
    metadata: (target) => {
      if (target === "ytsearch1:Blue Song Cool Artist audio") return TRACK_B;
      return "spawn-error";
    },
  });
  const message = createMessage();

  // Capture logs to prove secrets/tokens never reach them.
  const logged = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  console.log = (...args) => logged.push(args.join(" "));
  console.warn = (...args) => logged.push(args.join(" "));
  console.error = (...args) => logged.push(args.join(" "));
  try {
    await harness.controller.handleCommand(
      message,
      "spotify https://open.spotify.com/track/1234567890abcdefghijkl",
    );
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }

  assert.equal(harness.metadataCalls().length, 1);
  assert.equal(harness.metadataCalls()[0].args.at(-1), "ytsearch1:Blue Song Cool Artist audio");
  assert.match(message.replies[0], /YouTube audio, matched from Spotify metadata/);
  assert.match(message.replies[0], /Blue Song — Cool Artist/);
  assert.match(message.replies[0], /Now playing \*\*Second Song\*\*/);
  const everything = message.replies.join("\n") + logged.join("\n");
  assert.ok(!everything.includes("csecret-value"));
  assert.ok(!everything.includes("token-xyz-secret"));
  assert.ok(!/from Spotify(?! metadata)/.test(message.replies[0]));
  harness.controller.dispose();
});

test("spotify playlist command counts skipped unmatched tracks", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("accounts.spotify.com")) return jsonResponse({ access_token: "t", expires_in: 3600 });
    if (url.includes("/playlists/")) {
      return jsonResponse({
        name: "Road Trip",
        items: [
          { track: { name: "Match", artists: [{ name: "A" }] } },
          { track: { name: "Miss", artists: [{ name: "B" }] } },
        ],
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const harness = createHarness({
    env: { SPOTIFY_CLIENT_ID: "cid", SPOTIFY_CLIENT_SECRET: "csecret" },
    fetchImpl,
    metadata: (target) => (target.includes("Match") ? TRACK_A : "spawn-error"),
  });
  const message = createMessage();

  await harness.controller.handleCommand(
    message,
    "spotify https://open.spotify.com/playlist/1234567890abcdefghijkl",
  );
  assert.match(message.replies[0], /Added 1 of 2 tracks from Spotify playlist "Road Trip" as YouTube audio/);
  assert.match(message.replies[0], /Skipped 1/);
  harness.controller.dispose();
});

test("yt-dlp spawn failure surfaces friendly replies and no unhandled rejection", async () => {
  const harness = createHarness({ metadata: () => ({ exitCode: 1 }) });
  const message = createMessage();
  await harness.controller.handleCommand(message, "play something");
  assert.match(message.replies[0], /YouTube lookup failed/);
  assert.equal(harness.ffmpegCalls().length, 0);
  harness.controller.dispose();
});

test("play and skip during speech defer music instead of cutting off TTS", async () => {
  const harness = createHarness({
    metadata: (target) => (target.includes("second") ? TRACK_B : TRACK_A),
  });
  const message = createMessage();

  // Lumi is speaking before any music exists: play must not touch the player.
  harness.voice.setSpeaking("guild-1", true);
  await harness.controller.handleCommand(message, "play first song");
  assert.match(message.replies.at(-1), /I'll start playing once I'm done speaking/);
  assert.equal(harness.ffmpegCalls().length, 0);
  assert.equal(harness.voice.calls.getPlayer, 0);

  harness.voice.setSpeaking("guild-1", false);
  assert.equal(harness.ffmpegCalls().length, 1);
  const player = harness.voice.players.get("guild-1");
  assert.equal(player.played.length, 1);

  // Queue a second track, then skip while speaking.
  await harness.controller.handleCommand(message, "play second song");
  assert.match(message.replies.at(-1), /Added \*\*Second Song\*\* .*position 1\./);
  harness.voice.setSpeaking("guild-1", true);
  await harness.controller.handleCommand(message, "skip");
  assert.match(message.replies.at(-1), /Next up: \*\*Second Song\*\*.*once I'm done speaking/);
  assert.equal(harness.ffmpegCalls().length, 1);
  assert.equal(player.played.length, 1);

  harness.voice.setSpeaking("guild-1", false);
  assert.equal(harness.ffmpegCalls().length, 2);
  assert.equal(player.played.length, 2);
  harness.controller.dispose();
});

test("switching voice channels during play keeps the new session", async () => {
  const harness = createHarness({
    metadata: (target) => (target.includes("second") ? TRACK_B : TRACK_A),
  });
  const first = createMessage();
  await harness.controller.handleCommand(first, "play first song");
  assert.match(first.replies.at(-1), /Now playing \*\*First Song\*\*/);

  // ensureConnection fires the voice-cleanup hook (old connection destroyed).
  const switching = createMessage({ switchChannel: true });
  await harness.controller.handleCommand(switching, "play second song");
  assert.match(switching.replies.at(-1), /Now playing \*\*Second Song\*\*/);

  await harness.controller.handleCommand(switching, "queue");
  assert.match(switching.replies.at(-1), /Now playing: \*\*Second Song\*\*/);
  harness.controller.dispose();
});

test("spotify playlist skips report duplicates or queue cap rather than no-match", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("accounts.spotify.com")) return jsonResponse({ access_token: "t", expires_in: 3600 });
    if (url.includes("/playlists/")) {
      return jsonResponse({
        name: "Mix",
        items: [
          { track: { name: "First", artists: [{ name: "A" }] } },
          { track: { name: "Dup", artists: [{ name: "B" }] } },
        ],
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  // Both Spotify tracks resolve to the same YouTube video.
  const harness = createHarness({
    env: { SPOTIFY_CLIENT_ID: "cid", SPOTIFY_CLIENT_SECRET: "csecret" },
    fetchImpl,
    metadata: () => TRACK_A,
  });
  const message = createMessage();

  await harness.controller.handleCommand(
    message,
    "spotify https://open.spotify.com/playlist/1234567890abcdefghijkl",
  );
  assert.match(message.replies[0], /Added 1 of 2 tracks from Spotify playlist "Mix"/);
  assert.match(message.replies[0], /Skipped 1 \(1 already queued or over the queue cap\)/);
  harness.controller.dispose();
});

test("spotify command with nothing added because of duplicate reports that clearly", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("accounts.spotify.com")) return jsonResponse({ access_token: "t", expires_in: 3600 });
    if (url.endsWith("/tracks/1234567890abcdefghijkl")) {
      return jsonResponse({ name: "Blue Song", artists: [{ name: "Cool Artist" }] });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const harness = createHarness({
    env: { SPOTIFY_CLIENT_ID: "cid", SPOTIFY_CLIENT_SECRET: "csecret" },
    fetchImpl,
    metadata: () => TRACK_A,
  });
  const message = createMessage();

  // First play resolves TRACK_A; the Spotify match returns the same video.
  await harness.controller.handleCommand(message, "play first song");
  assert.match(message.replies.at(-1), /Now playing \*\*First Song\*\*/);

  await harness.controller.handleCommand(
    message,
    "spotify https://open.spotify.com/track/1234567890abcdefghijkl",
  );
  assert.match(message.replies.at(-1), /Nothing was added — that Spotify track is already queued or the queue is full\./);
  harness.controller.dispose();
});

test("playlist and channel YouTube URLs are rejected with a clear reply", async () => {
  const harness = createHarness();
  const message = createMessage();

  await harness.controller.handleCommand(message, "play https://www.youtube.com/playlist?list=PL1234567890");
  assert.match(message.replies.at(-1), /playlists aren't supported/);

  await harness.controller.handleCommand(message, "play https://www.youtube.com/@somechannel");
  assert.match(message.replies.at(-1), /doesn't point to a single video/);

  assert.equal(harness.metadataCalls().length, 0);
  harness.controller.dispose();
});

test("play with a plain video link works after URL validation", async () => {
  const harness = createHarness();
  const message = createMessage();
  await harness.controller.handleCommand(message, "play https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.match(message.replies.at(-1), /Now playing \*\*First Song\*\*/);
  assert.equal(harness.metadataCalls().length, 1);
  harness.controller.dispose();
});
