import test from "node:test";
import assert from "node:assert/strict";
import {
  buildMemorySaveRequest,
  classifyMemorySaveResponse,
  createConversationRecord,
  findSkillByName,
  getOrCreateAgentSessionId,
  isCurrentConversationResponse,
  parseSkillCommand,
  selectRestoredConversation,
  skillLookupErrorMessage,
} from "../../apps/web/src/conversation-state.js";

test("memory saves carry the revision and classify every response outcome", () => {
  assert.deepEqual(buildMemorySaveRequest(3, []), {
    version: 1,
    expectedRevision: 3,
    memories: [],
  });

  assert.deepEqual(
    classifyMemorySaveResponse(200, { status: "saved", revision: 4 }),
    { kind: "saved", revision: 4 },
  );
  // A success without a revision still counts as saved; the client keeps its own.
  assert.deepEqual(classifyMemorySaveResponse(200, null), {
    kind: "saved",
    revision: null,
  });

  assert.deepEqual(classifyMemorySaveResponse(409, null), { kind: "conflict" });
  assert.deepEqual(classifyMemorySaveResponse(400, null), {
    kind: "error",
    status: 400,
  });
  assert.deepEqual(classifyMemorySaveResponse(500, null), {
    kind: "error",
    status: 500,
  });
});

test("New Chat records receive distinct IDs without reusing the legacy ID", () => {
  const first = createConversationRecord();
  const second = createConversationRecord();
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.id, "sakura-main");
  assert.equal(first.mood, "neutral");
  assert.equal(first.manualSkillId, null);
  assert.deepEqual(first.messages, []);
});

test("skill commands distinguish selector, list, disable, and explicit names", () => {
  assert.deepEqual(parseSkillCommand("/skill"), { type: "selector" });
  assert.deepEqual(parseSkillCommand("/skills"), { type: "list" });
  assert.deepEqual(parseSkillCommand("/skill off"), { type: "off" });
  assert.deepEqual(parseSkillCommand("/skill stop-slop"), {
    type: "select",
    name: "stop-slop",
  });
  assert.equal(parseSkillCommand("not a command"), null);
  const skills = [{ id: "stop-slop", name: "stop-slop" }];
  assert.equal(findSkillByName(skills, "STOP-SLOP"), skills[0]);
  assert.equal(findSkillByName(skills, "missing"), undefined);
  assert.match(skillLookupErrorMessage("missing"), /Use \/skills to list installed skills/);
});

test("restart selects the last active conversation, falling back to the newest record", () => {
  const conversations = [
    { id: "sakura-main", title: "Lumi", updatedAt: "2025-01-01" },
    { id: "newer", title: "Newer", updatedAt: "2026-01-01" },
  ];
  assert.equal(selectRestoredConversation(conversations, "sakura-main").id, "sakura-main");
  assert.equal(selectRestoredConversation(conversations, "newer").id, "newer");
  // A stale id must not reopen the legacy transcript ahead of newer work.
  assert.equal(selectRestoredConversation(conversations, "missing").id, "newer");
  assert.equal(selectRestoredConversation(conversations, null).id, "newer");
});

test("agent sessions stay stable per conversation and separate across conversations", () => {
  const data = new Map();
  const storage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
  };
  const first = getOrCreateAgentSessionId("conversation-a", storage);
  assert.equal(getOrCreateAgentSessionId("conversation-a", storage), first);
  assert.notEqual(getOrCreateAgentSessionId("conversation-b", storage), first);
});

test("late model responses are accepted only for the currently selected conversation", () => {
  assert.equal(isCurrentConversationResponse("chat-a", "chat-a"), true);
  assert.equal(isCurrentConversationResponse("chat-a", "chat-b"), false);
  assert.equal(isCurrentConversationResponse("chat-a", null), false);
});
