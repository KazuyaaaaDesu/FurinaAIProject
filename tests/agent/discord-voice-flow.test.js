import test from "node:test";
import assert from "node:assert/strict";
import {
  extractWakeCommand,
  normalizeTranscript,
  routeVoiceTurn,
} from "../../apps/discord-bot/src/voice.js";

test("Discord voice normalizes and strips wake aliases", () => {
  assert.equal(normalizeTranscript("Lumi, what time is it?!"), "lumi what time is it");
  assert.equal(extractWakeCommand("Lumi, what time is it?!"), "what time is it?!");
  assert.equal(extractWakeCommand("Hey Lumi hello there"), "hello there");
  assert.equal(extractWakeCommand("only Lumi in the middle"), null);
});

test("bare wake opens a conversation window without an answer", () => {
  assert.deepEqual(routeVoiceTurn("Lumi"), { action: "open", prompt: "" });
  assert.deepEqual(routeVoiceTurn("hey lumi"), { action: "open", prompt: "" });
});

test("wake plus command responds immediately", () => {
  assert.deepEqual(routeVoiceTurn("Lumi what time is it"), {
    action: "respond",
    prompt: "what time is it",
  });
});

test("follow-ups respond while the conversation is open", () => {
  assert.deepEqual(routeVoiceTurn("and what about tomorrow", true), {
    action: "respond",
    prompt: "and what about tomorrow",
  });
});

test("speech is ignored without a wake word or open conversation", () => {
  assert.deepEqual(routeVoiceTurn("and what about tomorrow", false), {
    action: "ignore",
    prompt: "",
  });
  assert.deepEqual(routeVoiceTurn("   ", true), { action: "ignore", prompt: "" });
});
