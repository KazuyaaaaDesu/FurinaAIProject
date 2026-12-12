
import { useCallback, useEffect, useRef, useState } from "react";
import {
  chatAgent,
  classifyAgentEmotion,
  listAgentSkills,
  streamAgentChat,
  type AgentSkill,
  type AgentSkillTrace,
} from "./agent-api";
import {
  clearConversation as clearStoredConversation,
  createConversation as createStoredConversation,
  deleteConversation as deleteStoredConversation,
  getConversation as getStoredConversation,
  listConversations,
  renameConversation as renameStoredConversation,
  updateConversation as updateStoredConversation,
  type Conversation,
  type ConversationMessage,
  type ConversationMood,
} from "./conversation-api";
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
} from "./conversation-state.js";
import SpeechBubble from "./SpeechBubble";
import "./App.css";

const MEMORY_URL = "http://127.0.0.1:4317/api/memories";
const SPEECH_BRIDGE_URL = "http://127.0.0.1:4318";
const ACTIVE_CONVERSATION_KEY = "lumi-active-conversation-id";
const EMOTION_CHANNEL = "lumi-avatar-emotion";
const DISPLAY_MODE_CHANNEL = "lumi-display-mode";
const AVATAR_COMMAND_KEY = "lumi-avatar-command";
const AVATAR_COMMAND_CHANNEL = "lumi-avatar-command";

const MAX_MEMORIES = 200;
const MAX_MEMORY_LENGTH = 1000;
const AMBIENT_MIN_DELAY = 8 * 1000;
const AMBIENT_MAX_DELAY = 12 * 1000;
const AMBIENT_COOLDOWN = 15 * 1000;

type DisplayMode = "2d" | "sprite";
type VoiceLanguage = "auto" | "ja" | "en" | "zh";
type AvatarCommandAction = "memories" | "preferences";

function isVoiceLanguage(value: string | null): value is VoiceLanguage {
  return (
    value === "auto" ||
    value === "ja" ||
    value === "en" ||
    value === "zh"
  );
}

type LumiEmotion =
  | "neutral"
  | "happy"
  | "pout"
  | "shy"
  | "smug"
  | "surprised"
  | "sparkle";

const VALID_EMOTIONS = new Set<LumiEmotion>([
  "neutral",
  "happy",
  "pout",
  "shy",
  "smug",
  "surprised",
  "sparkle",
]);

type Message = {
  role: "system" | "user" | "assistant";
  content: string;
  images?: string[];
};

type StoredMemory = {
  id: string;
  content: string;
  createdAt: string;
};

type MemoryStore = {
  version: 1;
  revision?: number;
  memories: StoredMemory[];
};

type SpeechBubbleBridge = {
  setSpeechBubbleEnabled: (enabled: boolean) => void;
  updateSpeechBubble: (text: string) => void;
  onSpeechBubbleEnabled: (
    callback: (enabled: boolean) => void,
  ) => () => void;
};

type BrowserSpeechState = {
  enabled?: boolean;
  text?: string;
};

function getSpeechBubbleBridge(): SpeechBubbleBridge | undefined {
  return (
    window as Window & {
      sakuraDesktop?: SpeechBubbleBridge;
    }
  ).sakuraDesktop;
}



async function browserSpeechCommand(
  action: "set-enabled" | "update-text",
  payload: { enabled: boolean } | { text: string },
): Promise<boolean> {
  try {
    const response = await fetch(`${SPEECH_BRIDGE_URL}/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...payload }),
    });

    if (!response.ok) {
      const details = await response.text();
      console.error(
        `[Lumi] Speech bridge rejected "${action}" (HTTP ${response.status}):`,
        details,
      );
      return false;
    }

    return true;
  } catch (error) {
    console.warn("[Lumi] Browser speech bridge unavailable:", error);
    return false;
  }
}

async function getBrowserSpeechState(): Promise<BrowserSpeechState | null> {
  try {
    const response = await fetch(`${SPEECH_BRIDGE_URL}/state`);

    if (!response.ok) return null;

    return (await response.json()) as BrowserSpeechState;
  } catch {
    return null;
  }
}

const INITIAL_GREETING: Message = {
  role: "assistant",
  content: "Oh? You're here. What is it?",
};

function cleanAssistantText(raw: string): string {
  return raw
    .replace(/\[\[emotion:[a-z]+\]\]/gi, "")
    .replace(/\[\[emotion:[^\]]*$/gi, "")
    .trim();
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function chooseLumiEmotion(
  assistantReply: string,
  sessionId: string,
  signal: AbortSignal,
): Promise<LumiEmotion> {
  const emotion = await classifyAgentEmotion(
    assistantReply,
    sessionId,
    signal,
  );
  return VALID_EMOTIONS.has(emotion as LumiEmotion)
    ? (emotion as LumiEmotion)
    : "neutral";
}

async function captureFrame(video: HTMLVideoElement): Promise<string> {
  if (!video.videoWidth || !video.videoHeight) {
    throw new Error("The shared screen has no readable dimensions.");
  }

  const scale = Math.min(1, 640 / video.videoWidth);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);

  const context = canvas.getContext("2d");
  if (!context) throw new Error("Couldn't process the screenshot.");

  context.drawImage(video, 0, 0, canvas.width, canvas.height);

  const dataUrl = canvas.toDataURL("image/jpeg", 0.55);
  const base64 = dataUrl.split(",")[1];

  if (!base64) throw new Error("Couldn't prepare the screenshot.");
  return base64;
}

function getRandomAmbientDelay(): number {
  return (
    AMBIENT_MIN_DELAY +
    Math.random() * (AMBIENT_MAX_DELAY - AMBIENT_MIN_DELAY)
  );
}

function isNoComment(text: string): boolean {
  const normalized = text
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/[.!]+$/g, "")
    .toLowerCase();

  return (
    !normalized ||
    normalized === "no_comment" ||
    normalized === "no comment" ||
    normalized === "nothing changed" ||
    normalized === "no observation"
  );
}

function ChatApp() {
  const [messages, setMessages] = useState<Message[]>([INITIAL_GREETING]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [activeMood, setActiveMood] = useState<ConversationMood>("neutral");
  const [activeSkillTrace, setActiveSkillTrace] = useState<AgentSkillTrace | null>(null);
  const [availableSkills, setAvailableSkills] = useState<AgentSkill[]>([]);
  const [skillSelectorOpen, setSkillSelectorOpen] = useState(false);
  const [conversationActionBusy, setConversationActionBusy] = useState(false);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [storageReady, setStorageReady] = useState(false);
  const [screenImage, setScreenImage] = useState<string | null>(null);
  const [screenPreview, setScreenPreview] = useState<string | null>(null);

  const [memories, setMemories] = useState<StoredMemory[]>([]);
  // Revision of the store this window last read. Every save sends it back so a
  // second window cannot silently overwrite memories it never saw.
  const [memoryRevision, setMemoryRevision] = useState(0);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [memoryPanelOpen, setMemoryPanelOpen] = useState(false);
  const [memoryLoading, setMemoryLoading] = useState(false);

  const [ambientEnabled, setAmbientEnabled] = useState(false);
  const [ambientStarting, setAmbientStarting] = useState(false);
  const [speechBubbleEnabled, setSpeechBubbleEnabled] = useState(false);
  const [voiceEnabled, setVoiceEnabled] = useState(
    () => window.localStorage.getItem("Lumi-voice-enabled") === "true",
  );
  const [voiceOptionsOpen, setVoiceOptionsOpen] = useState(false);
  const [voiceLanguage, setVoiceLanguage] = useState<VoiceLanguage>(() => {
    const saved = window.localStorage.getItem("Lumi-voice-language");
    return isVoiceLanguage(saved) ? saved : "auto";
  });
  const [voiceRate, setVoiceRate] = useState(() =>
    Number(window.localStorage.getItem("Lumi-voice-rate") || "1"),
  );

  const [displayMode, setDisplayMode] = useState<DisplayMode>(() =>
    window.localStorage.getItem("lumi-display-mode") === "sprite"
      ? "sprite"
      : "2d",
  );
  const activeConversation = conversations.find(
    ({ id }) => id === activeConversationId,
  );

  const bottomRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const emotionChannelRef = useRef<BroadcastChannel | null>(null);

  const messagesRef = useRef<Message[]>([INITIAL_GREETING]);
  const busyRef = useRef(false);
  const activeConversationIdRef = useRef<string | null>(null);
  const activeMoodRef = useRef<ConversationMood>("neutral");
  const revisionsRef = useRef(new Map<string, number>());
  const dirtyConversationIdsRef = useRef(new Set<string>());
  const conversationSaveQueuesRef = useRef(new Map<string, Promise<void>>());

  const ambientEnabledRef = useRef(false);
  const ambientCheckRunningRef = useRef(false);
  const ambientStreamRef = useRef<MediaStream | null>(null);
  const ambientVideoRef = useRef<HTMLVideoElement | null>(null);
  const ambientTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previousFrameRef = useRef<string | null>(null);
  const lastAmbientCommentAtRef = useRef(0);
  const lastAmbientCommentRef = useRef("");

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  // Receive speech-bubble state from the desktop bridge, or poll the browser bridge.
  useEffect(() => {
    let cancelled = false;
    const bridge = getSpeechBubbleBridge();

    const syncBrowserState = async () => {
      if (bridge) return;

      const state = await getBrowserSpeechState();

      if (!cancelled && typeof state?.enabled === "boolean") {
        setSpeechBubbleEnabled(state.enabled);
      }
    };

    const unsubscribe = bridge?.onSpeechBubbleEnabled((enabled) => {
      setSpeechBubbleEnabled(enabled);
    });

    void syncBrowserState();

    const pollId = bridge
      ? null
      : window.setInterval(() => {
          void syncBrowserState();
        }, 2000);

    return () => {
      cancelled = true;
      unsubscribe?.();

      if (pollId !== null) {
        window.clearInterval(pollId);
      }
    };
  }, []);

  // Send the latest assistant response to the speech bubble.
  useEffect(() => {
    const latestAssistantMessage = [...messages]
      .reverse()
      .find(
        (message) =>
          message.role === "assistant" && message.content.trim().length > 0,
      );

    if (!latestAssistantMessage) return;

    const text = latestAssistantMessage.content;
    const bridge = getSpeechBubbleBridge();

    if (bridge) {
      bridge.updateSpeechBubble(text);
    } else {
      void browserSpeechCommand("update-text", { text });
    }
  }, [messages]);

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;

    const channel = new BroadcastChannel(EMOTION_CHANNEL);
    emotionChannelRef.current = channel;

    return () => {
      channel.close();
      emotionChannelRef.current = null;
    };
  }, []);

  // Receive desktop pet toolbar commands, including Pet Preferences.
  
  useEffect(() => {
    const handleAvatarCommand = (value: unknown) => {
      if (typeof value !== "object" || value === null) return;

      const command = value as Record<string, unknown>;

      if (
        typeof command.id !== "string" ||
        typeof command.action !== "string"
      ) {
        return;
      }

      const action = command.action as AvatarCommandAction;

      switch (action) {
        case "memories":
          setMemoryPanelOpen(true);
          break;

        case "preferences":
          setVoiceOptionsOpen(true);
          break;

        default:
          return;
      }

      // Clear the command only if it is the command we just handled.
      try {
        const stored = window.localStorage.getItem(AVATAR_COMMAND_KEY);

        if (stored) {
          const storedCommand: unknown = JSON.parse(stored);

          if (
            typeof storedCommand === "object" &&
            storedCommand !== null &&
            (storedCommand as Record<string, unknown>).id === command.id
          ) {
            window.localStorage.removeItem(AVATAR_COMMAND_KEY);
          }
        }
      } catch (error) {
        console.warn(
          "[Lumi] Could not clear the handled avatar command:",
          error,
        );
      }
    };

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== AVATAR_COMMAND_KEY || !event.newValue) return;

      try {
        handleAvatarCommand(JSON.parse(event.newValue) as unknown);
      } catch (error) {
        console.warn(
          "[Lumi] Could not read an avatar toolbar command:",
          error,
        );
      }
    };

    const channel =
      typeof BroadcastChannel === "undefined"
        ? null
        : new BroadcastChannel(AVATAR_COMMAND_CHANNEL);

    const handleBroadcast = (event: MessageEvent<unknown>) => {
      handleAvatarCommand(event.data);
    };

    channel?.addEventListener("message", handleBroadcast);
    window.addEventListener("storage", handleStorage);

    const unsubscribeMemoryRequest =
      window.sakuraDesktop?.onOpenMemories?.(() => {
        setMemoryPanelOpen(true);
      });

    // Handle a command that was stored before this effect started.
    try {
      const stored = window.localStorage.getItem(AVATAR_COMMAND_KEY);

      if (stored) {
        handleAvatarCommand(JSON.parse(stored) as unknown);
      }
    } catch (error) {
      console.warn(
        "[Lumi] Could not read a pending avatar toolbar command:",
        error,
      );
    }

    return () => {
      channel?.removeEventListener("message", handleBroadcast);
      channel?.close();
      window.removeEventListener("storage", handleStorage);
      unsubscribeMemoryRequest?.();
    };
  }, []);


  useEffect(() => {
    window.localStorage.setItem("lumi-display-mode", displayMode);

    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(DISPLAY_MODE_CHANNEL);
      channel.postMessage(displayMode);
      channel.close();
    }

    window.sakuraDesktop?.setDisplayMode?.(displayMode);
  }, [displayMode]);

  useEffect(() => {
    const unsubscribe = window.sakuraDesktop?.onDisplayMode?.((mode) => {
      setDisplayMode(mode);
    });

    return () => unsubscribe?.();
  }, []);

  const activateConversation = useCallback((conversation: Conversation) => {
    const restored: Message[] = conversation.messages
      .filter(
        (message) =>
          (message.role === "user" || message.role === "assistant") &&
          typeof message.content === "string",
      )
      .map((message) => ({ role: message.role, content: message.content }));
    const nextMessages = restored.length ? restored : [INITIAL_GREETING];
    const mood = conversation.mood ?? "neutral";

    activeConversationIdRef.current = conversation.id;
    activeMoodRef.current = mood;
    messagesRef.current = nextMessages;
    setActiveConversationId(conversation.id);
    setActiveMood(mood);
    setActiveSkillTrace(null);
    setMessages(nextMessages);
    setInput("");
    setScreenImage(null);
    setScreenPreview(null);
    setError("");
    window.localStorage.setItem(ACTIVE_CONVERSATION_KEY, conversation.id);
    getOrCreateAgentSessionId(conversation.id, window.localStorage);
    emotionChannelRef.current?.postMessage(mood);
  }, []);

  const updateConversationState = useCallback((saved: Conversation) => {
    revisionsRef.current.set(saved.id, saved.revision);
    dirtyConversationIdsRef.current.delete(saved.id);
    setConversations((current) => {
      const exists = current.some((item) => item.id === saved.id);
      return exists
        ? current.map((item) => item.id === saved.id ? saved : item)
        : [saved, ...current];
    });
  }, []);

  const saveConversation = useCallback(async (
    conversationMessages: Message[],
    conversationId = activeConversationIdRef.current,
    mood = activeMoodRef.current,
  ) => {
    if (!conversationId) throw new Error("No active conversation to save.");
    dirtyConversationIdsRef.current.add(conversationId);
    const previous = conversationSaveQueuesRef.current.get(conversationId) ??
      Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
      const persistedMessages: ConversationMessage[] = conversationMessages
        .flatMap((message) =>
          message.role === "user" || message.role === "assistant"
            ? [{ role: message.role, content: message.content }]
            : [],
        );
      const saved = await updateStoredConversation(
        conversationId,
        revisionsRef.current.get(conversationId) ?? 0,
        { messages: persistedMessages, mood },
      );
      updateConversationState(saved);
      return saved;
    });
    const settled = operation.then(() => {}, () => {});
    conversationSaveQueuesRef.current.set(conversationId, settled);
    try {
      return await operation;
    } finally {
      if (conversationSaveQueuesRef.current.get(conversationId) === settled) {
        conversationSaveQueuesRef.current.delete(conversationId);
      }
    }
  }, [updateConversationState]);

  // Restore the last selected conversation, or preserve the legacy default.
  useEffect(() => {
    let cancelled = false;

    async function loadConversation() {
      try {
        let savedConversations = await listConversations();

        if (cancelled) return;
        revisionsRef.current = new Map(
          savedConversations.map(({ id, revision }) => [id, revision]),
        );

        let selected = selectRestoredConversation(
          savedConversations,
          window.localStorage.getItem(ACTIVE_CONVERSATION_KEY),
        );
        if (!selected) {
          const created = await createStoredConversation(
            createConversationRecord(),
          );
          savedConversations = [created];
          revisionsRef.current.set(created.id, created.revision);
          selected = created;
        }
        if (cancelled) return;

        setConversations(savedConversations);
        activateConversation(selected);
        setStorageReady(true);
      } catch (loadError) {
        if (!cancelled) {
          setError(
            `Storage connection failed: ${getErrorMessage(loadError)}. Make sure Lumi's local storage server is running.`,
          );
        }
      }
    }

    void loadConversation();

    return () => {
      cancelled = true;
    };
  }, [activateConversation]);

  useEffect(() => {
    let cancelled = false;
    void listAgentSkills()
      .then((skills) => {
        if (!cancelled) setAvailableSkills(skills);
      })
      .catch((skillError: unknown) => {
        if (!cancelled) {
          console.warn("[Lumi] Skill catalog unavailable:", skillError);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Fetching and applying are separate: the effect calls the pure fetch and
  // applies the result in a callback (the pattern React expects), while the 409
  // conflict path can reuse both without touching the effect.
  async function fetchMemoryStore(): Promise<MemoryStore> {
    const response = await fetch(MEMORY_URL);

    if (!response.ok) {
      throw new Error(`Memory server returned HTTP ${response.status}`);
    }

    const store = (await response.json()) as MemoryStore;

    if (
      store.version !== 1 ||
      !Array.isArray(store.memories) ||
      !store.memories.every(
        (memory) =>
          memory &&
          typeof memory.id === "string" &&
          typeof memory.content === "string" &&
          typeof memory.createdAt === "string",
      )
    ) {
      throw new Error("The memory storage format is invalid.");
    }

    return store;
  }

  function applyMemoryStore(store: MemoryStore) {
    setMemories(store.memories);
    setMemoryRevision(typeof store.revision === "number" ? store.revision : 0);
  }

  useEffect(() => {
    let cancelled = false;

    void fetchMemoryStore()
      .then((store) => {
        if (!cancelled) applyMemoryStore(store);
      })
      .catch((loadError: unknown) => {
        if (cancelled) return;

        console.error("[Lumi] Could not load memories:", loadError);
        setError(
          `Memory loading failed: ${getErrorMessage(loadError)}. Chat history can still work independently.`,
        );
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const conversationNavigationDisabled =
    busy || conversationActionBusy || !storageReady;

  // Persist the complete memory list. Only update UI state after success.
  async function persistMemories(nextMemories: StoredMemory[]) {
    const response = await fetch(MEMORY_URL, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildMemorySaveRequest(memoryRevision, nextMemories)),
    });

    // One read, then classify: the body may be JSON on success and text on error.
    const raw = await response.text().catch(() => "");
    let payload: { revision?: number } | null;
    try {
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = null;
    }

    const outcome = classifyMemorySaveResponse(response.status, payload);

    if (outcome.kind === "conflict") {
      // Another window saved while this one was open. Reload so the list on
      // screen matches the file, and let the caller report the conflict.
      void fetchMemoryStore()
        .then(applyMemoryStore)
        .catch(() => {});
      throw new Error(
        "Memories changed in another window. The list was reloaded; try again.",
      );
    }

    if (outcome.kind === "error") {
      throw new Error(
        `Memory save failed (HTTP ${outcome.status}): ${raw || "no details"}`,
      );
    }

    if (outcome.revision !== null) {
      setMemoryRevision(outcome.revision);
    }
  }

  async function addMemory() {
    const content = memoryDraft.trim();

    if (!content || memoryLoading) return;

    if (content.length > MAX_MEMORY_LENGTH) {
      setError(
        `A memory must be ${MAX_MEMORY_LENGTH} characters or fewer.`,
      );
      return;
    }

    if (memories.length >= MAX_MEMORIES) {
      setError("Lumi's memory is full. Delete an old memory first.");
      return;
    }

    if (
      memories.some(
        (memory) => memory.content.toLowerCase() === content.toLowerCase(),
      )
    ) {
      setError("That memory is already saved.");
      return;
    }

    const nextMemories: StoredMemory[] = [
      ...memories,
      {
        id: crypto.randomUUID(),
        content,
        createdAt: new Date().toISOString(),
      },
    ];

    setMemoryLoading(true);
    setError("");

    try {
      await persistMemories(nextMemories);
      setMemories(nextMemories);
      setMemoryDraft("");
    } catch (saveError) {
      setError(`Couldn't save memory: ${getErrorMessage(saveError)}`);
    } finally {
      setMemoryLoading(false);
    }
  }

  async function deleteMemory(id: string) {
    if (memoryLoading) return;

    const nextMemories = memories.filter((memory) => memory.id !== id);

    setMemoryLoading(true);
    setError("");

    try {
      await persistMemories(nextMemories);
      setMemories(nextMemories);
    } catch (deleteError) {
      setError(`Couldn't delete memory: ${getErrorMessage(deleteError)}`);
    } finally {
      setMemoryLoading(false);
    }
  }

  async function clearAllMemories() {
    if (memoryLoading || memories.length === 0) return;

    const confirmed = window.confirm(
      "Delete all of Lumi's saved memories? This will not delete your conversation history.",
    );

    if (!confirmed) return;

    setMemoryLoading(true);
    setError("");

    try {
      await persistMemories([]);
      setMemories([]);
    } catch (clearError) {
      setError(`Couldn't clear memories: ${getErrorMessage(clearError)}`);
    } finally {
      setMemoryLoading(false);
    }
  }

  function stopAmbientMode(showStatus = true) {
    ambientEnabledRef.current = false;

    if (ambientTimeoutRef.current) {
      clearTimeout(ambientTimeoutRef.current);
      ambientTimeoutRef.current = null;
    }

    const stream = ambientStreamRef.current;
    const video = ambientVideoRef.current;

    ambientStreamRef.current = null;
    ambientVideoRef.current = null;
    previousFrameRef.current = null;
    ambientCheckRunningRef.current = false;

    stream?.getTracks().forEach((track) => track.stop());

    if (video) {
      video.pause();
      video.srcObject = null;
    }

    setAmbientEnabled(false);
    setAmbientStarting(false);

    if (showStatus) setError("");
  }

  async function runAmbientCheck() {
    if (!ambientEnabledRef.current) return;

    if (ambientCheckRunningRef.current || busyRef.current) {
      scheduleAmbientCheck();
      return;
    }

    const requestConversationId = activeConversationIdRef.current;
    if (!requestConversationId) return;
    const requestSessionId = getOrCreateAgentSessionId(
      requestConversationId,
      window.localStorage,
    );
    const requestConversation = conversations.find(
      ({ id }) => id === requestConversationId,
    );
    const video = ambientVideoRef.current;
    const previousFrame = previousFrameRef.current;

    if (!video || !previousFrame) {
      stopAmbientMode(false);
      setError(
        "Ambient Mode stopped because the screen-sharing stream is unavailable.",
      );
      return;
    }

    ambientCheckRunningRef.current = true;

    try {
      const currentFrame = await captureFrame(video);

      if (!ambientEnabledRef.current) return;

      previousFrameRef.current = currentFrame;

      const result = await chatAgent({
        channel: "ambient",
        conversationId: requestConversationId,
        sessionId: requestSessionId,
        history: [],
        conversationContext: {
          mood: requestConversation?.mood ?? "neutral",
          ...(requestConversation?.summary
            ? { summary: requestConversation.summary }
            : {}),
          ...(requestConversation?.instructions
            ? { instructions: requestConversation.instructions }
            : {}),
        },
        manualSkillId: requestConversation?.manualSkillId ?? null,
        text:
          "Look at this current desktop screenshot. " +
          "Make one brief, natural in-character comment only if " +
          "something visible is worth mentioning. Avoid generic " +
          "observations and repeated comments. Otherwise return " +
          "exactly NO_COMMENT.",
        image: { mimeType: "image/jpeg", data: currentFrame },
      });
      if (
        !ambientEnabledRef.current ||
        !isCurrentConversationResponse(
          requestConversationId,
          activeConversationIdRef.current,
        )
      ) return;

      const remark = cleanAssistantText(result.message.content);

      if (!remark || isNoComment(remark)) return;

      const now = Date.now();

      if (now - lastAmbientCommentAtRef.current < AMBIENT_COOLDOWN) {
        return;
      }

      if (
        remark.toLowerCase() ===
        lastAmbientCommentRef.current.toLowerCase()
      ) {
        return;
      }

      if (busyRef.current) return;

      lastAmbientCommentAtRef.current = now;
      lastAmbientCommentRef.current = remark;

      const updatedMessages: Message[] = [
        ...messagesRef.current,
        { role: "assistant", content: remark },
      ];
      let replyMood = activeMoodRef.current;

      messagesRef.current = updatedMessages;
      setMessages(updatedMessages);

      // Speak Ambient Mode comments through OmniVoice when voice is enabled.
      if (voiceEnabled && window.sakuraDesktop?.speakText) {
        void window.sakuraDesktop
          .speakText(remark)
          .then((result) => {
            if (!result.ok && result.error) {
              console.error("[Lumi] Ambient voice failed:", result.error);
              setError(`Lumi voice failed: ${result.error}`);
            }
          })
          .catch((voiceError: unknown) => {
            console.error("[Lumi] Ambient voice failed:", voiceError);
            setError(`Lumi voice failed: ${getErrorMessage(voiceError)}`);
          });
      }

      try {
        const emotion = await chooseLumiEmotion(
          remark,
          requestSessionId,
          new AbortController().signal,
        );

        if (
          ambientEnabledRef.current &&
          isCurrentConversationResponse(
            requestConversationId,
            activeConversationIdRef.current,
          )
        ) {
          replyMood = emotion;
          activeMoodRef.current = emotion;
          setActiveMood(emotion);
          emotionChannelRef.current?.postMessage(emotion);
        }
      } catch (emotionError) {
        console.warn(
          "[Lumi] Ambient emotion classification failed:",
          emotionError,
        );

        if (ambientEnabledRef.current) {
          emotionChannelRef.current?.postMessage("neutral");
        }
      }

      try {
        if (isCurrentConversationResponse(
          requestConversationId,
          activeConversationIdRef.current,
        )) {
          await saveConversation(
            updatedMessages,
            requestConversationId,
            replyMood,
          );
        }
      } catch (saveError) {
        console.warn(
          "[Lumi] Could not save ambient comment:",
          saveError,
        );
      }
    } catch (ambientError) {
      if (!isCurrentConversationResponse(
        requestConversationId,
        activeConversationIdRef.current,
      )) return;
      const errorMessage = getErrorMessage(ambientError);

      console.error("[Lumi] Ambient check failed:", ambientError);

      const memoryError =
        /requires more system memory|not enough memory/i.test(errorMessage);

      const contextError =
        /exceeds the available context size|context length|too many tokens/i.test(
          errorMessage,
        );

      if (memoryError || contextError) {
        stopAmbientMode(false);

        setError(
          memoryError
            ? "Ambient Mode paused because the vision model needs more memory. Reduce screenshot size or context usage before restarting."
            : "Ambient Mode paused because the screenshot request exceeds the vision context. Increase num_ctx carefully or reduce screenshot size before restarting.",
        );

        return;
      }

      if (ambientEnabledRef.current) {
        setError(`Ambient check failed: ${errorMessage}`);
      }
    } finally {
      ambientCheckRunningRef.current = false;

      if (ambientEnabledRef.current) {
        scheduleAmbientCheck();
      }
    }
  }

  function scheduleAmbientCheck() {
    if (!ambientEnabledRef.current) return;

    if (ambientTimeoutRef.current) {
      clearTimeout(ambientTimeoutRef.current);
    }

    ambientTimeoutRef.current = setTimeout(() => {
      ambientTimeoutRef.current = null;
      void runAmbientCheck();
    }, getRandomAmbientDelay());
  }

  async function startAmbientMode() {
    if (ambientEnabledRef.current || ambientStarting || !storageReady) {
      return;
    }

    setError("");

    console.log("[Ambient] Desktop bridge:", Boolean(window.sakuraDesktop));
    console.log(
      "[Ambient] getDisplayMedia:",
      typeof navigator.mediaDevices?.getDisplayMedia,
    );
    console.log("[Ambient] secure context:", window.isSecureContext);

    if (!navigator.mediaDevices?.getDisplayMedia) {
      setError(
        "Screen capture is unavailable here. Open Lumi in a supported browser context.",
      );
      return;
    }

    setAmbientStarting(true);

    let stream: MediaStream | null = null;
    let video: HTMLVideoElement | null = null;
    let startupStep = "requesting screen capture";

    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false,
      });

      startupStep = "creating video element";
      video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;

      startupStep = "waiting for video metadata";

      if (video.readyState < HTMLMediaElement.HAVE_METADATA) {
        await new Promise<void>((resolve, reject) => {
          video!.onloadedmetadata = () => resolve();
          video!.onerror = () =>
            reject(new Error("Couldn't read the selected screen."));
        });
      }

      startupStep = "playing captured video";
      await video.play();

      if (!video.videoWidth || !video.videoHeight) {
        throw new Error("The selected screen has no readable dimensions.");
      }

      startupStep = "capturing initial frame";
      const baseline = await captureFrame(video);

      startupStep = "checking screen stream";

      if (!stream.active) {
        throw new Error(
          "Screen sharing ended before Ambient Mode could start.",
        );
      }

      startupStep = "initializing Ambient Mode";

      ambientStreamRef.current = stream;
      ambientVideoRef.current = video;
      previousFrameRef.current = baseline;
      lastAmbientCommentAtRef.current = 0;
      lastAmbientCommentRef.current = "";
      ambientEnabledRef.current = true;

      stream.getVideoTracks().forEach((track) => {
        track.addEventListener(
          "ended",
          () => {
            if (ambientEnabledRef.current) {
              stopAmbientMode(false);
              setError("Ambient Mode stopped because screen sharing ended.");
            }
          },
          { once: true },
        );
      });

      setAmbientEnabled(true);
      setError("");
      scheduleAmbientCheck();
    } catch (startError) {
      console.error("[Ambient] Failed at step:", startupStep);
      console.error("[Ambient] Startup failed:", startError);
      console.error(
        "[Ambient] Error name:",
        startError instanceof Error ? startError.name : typeof startError,
      );
      console.error(
        "[Ambient] Error message:",
        startError instanceof Error
          ? startError.message
          : String(startError),
      );

      stream?.getTracks().forEach((track) => track.stop());

      if (video) {
        video.pause();
        video.srcObject = null;
      }

      if (
        startError instanceof DOMException &&
        ["AbortError", "NotAllowedError"].includes(startError.name)
      ) {
        setError(
          "Ambient Mode wasn't started. Screen-sharing permission was cancelled.",
        );
      } else {
        setError(`Couldn't start Ambient Mode: ${getErrorMessage(startError)}`);
      }
    } finally {
      setAmbientStarting(false);
    }
  }

  async function captureScreen() {
    setError("");

    if (!navigator.mediaDevices?.getDisplayMedia) {
      setError(
        "Screen capture is unavailable here. Open Lumi in a supported browser context.",
      );
      return;
    }

    let stream: MediaStream | null = null;
    let video: HTMLVideoElement | null = null;

    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false,
      });

      video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;

      if (video.readyState < HTMLMediaElement.HAVE_METADATA) {
        await new Promise<void>((resolve, reject) => {
          video!.onloadedmetadata = () => resolve();
          video!.onerror = () =>
            reject(new Error("Couldn't read the selected screen."));
        });
      }

      await video.play();

      if (!video.videoWidth || !video.videoHeight) {
        throw new Error("The selected screen has no readable dimensions.");
      }

      const scale = Math.min(1, 1600 / video.videoWidth);
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);

      const context = canvas.getContext("2d");
      if (!context) throw new Error("Couldn't process the screenshot.");

      context.drawImage(video, 0, 0, canvas.width, canvas.height);

      const preview = canvas.toDataURL("image/jpeg", 0.85);
      const base64Image = preview.split(",")[1];

      if (!base64Image) throw new Error("Couldn't prepare the screenshot.");

      setScreenPreview(preview);
      setScreenImage(base64Image);
    } catch (captureError) {
      if (
        captureError instanceof DOMException &&
        ["AbortError", "NotAllowedError"].includes(captureError.name)
      ) {
        return;
      }

      setError(getErrorMessage(captureError) || "Screen capture failed.");
    } finally {
      stream?.getTracks().forEach((track) => track.stop());

      if (video) {
        video.pause();
        video.srcObject = null;
      }
    }
  }

  async function setManualSkillSelection(
    manualSkillId: string | null,
    conversationId = activeConversationIdRef.current,
  ) {
    if (!conversationId) throw new Error("No active conversation to update.");
    setConversationActionBusy(true);
    try {
      const saved = await updateStoredConversation(
        conversationId,
        revisionsRef.current.get(conversationId) ?? 0,
        { manualSkillId },
      );
      updateConversationState(saved);
      if (conversationId === activeConversationIdRef.current) {
        setActiveSkillTrace(null);
      }
      setSkillSelectorOpen(false);
    } finally {
      setConversationActionBusy(false);
    }
  }

  async function appendLocalAssistantMessage(
    content: string,
    conversationId = activeConversationIdRef.current,
  ) {
    if (!conversationId || conversationId !== activeConversationIdRef.current) return;
    const updated = [...messagesRef.current, { role: "assistant" as const, content }];
    messagesRef.current = updated;
    setMessages(updated);
    await saveConversation(updated, conversationId, activeMoodRef.current);
  }

  async function sendMessage() {
    const text = input.trim();

    const requestConversationId = activeConversationIdRef.current;
    if (busy || !storageReady || !requestConversationId) return;
    const skillCommand = parseSkillCommand(text);
    if (skillCommand?.type === "selector") {
      setInput("");
      setError("");
      try {
        const skills = await listAgentSkills();
        setAvailableSkills(skills);
        setSkillSelectorOpen(true);
      } catch (skillError) {
        setError(`Couldn't load installed skills: ${getErrorMessage(skillError)}`);
      }
      return;
    }
    if (skillCommand?.type === "off") {
      setInput("");
      setError("");
      try {
        await setManualSkillSelection(null, requestConversationId);
        await appendLocalAssistantMessage(
          "Manual skill selection is off. Lumi will choose skills automatically.",
          requestConversationId,
        );
      } catch (skillError) {
        setError(`Couldn't update skill selection: ${getErrorMessage(skillError)}`);
      }
      return;
    }
    if (skillCommand?.type === "select") {
      setInput("");
      setError("");
      try {
        const skills = await listAgentSkills();
        setAvailableSkills(skills);
        const selected = findSkillByName(skills, skillCommand.name);
        if (!selected) {
          setError(skillLookupErrorMessage(skillCommand.name));
          return;
        }
        await setManualSkillSelection(selected.id, requestConversationId);
        await appendLocalAssistantMessage(
          `Manual skill selected: ${selected.name}. Its instructions will be included in Lumi's next response.`,
          requestConversationId,
        );
      } catch (skillError) {
        setError(`Couldn't update skill selection: ${getErrorMessage(skillError)}`);
      }
      return;
    }
    if (skillCommand?.type === "list") {
      setInput("");
      setError("");
      try {
        const skills = await listAgentSkills();
        setAvailableSkills(skills);
        const activeId = conversations.find(({ id }) =>
          id === requestConversationId
        )?.manualSkillId;
        const listing = skills.length
          ? skills.map(({ id, name, description }) =>
            `• ${name} (${id})${id === activeId ? " — active" : ""}\n  ${description}`
          ).join("\n")
          : "No skills are currently installed.";
        await appendLocalAssistantMessage(
          `Installed skills:\n${listing}\n\nUse /skill to select one or /skill off to return to automatic selection.`,
          requestConversationId,
        );
      } catch (skillError) {
        setError(`Couldn't list installed skills: ${getErrorMessage(skillError)}`);
      }
      return;
    }
    if (!text && !screenImage) return;
    const requestSessionId = getOrCreateAgentSessionId(
      requestConversationId,
      window.localStorage,
    );
    const requestConversation = conversations.find(
      ({ id }) => id === requestConversationId,
    );

    const attachedImage = screenImage;

    const userMessage: Message = {
      role: "user",
      content:
        text ||
        "Describe what is visible in this screenshot and tell me what you think.",
      ...(attachedImage ? { images: [attachedImage] } : {}),
    };

    const updatedMessages = [...messagesRef.current, userMessage];
    const assistantMessageIndex = updatedMessages.length;

    messagesRef.current = [
      ...updatedMessages,
      { role: "assistant", content: "" },
    ];

    setMessages(messagesRef.current);
    setInput("");
    setScreenImage(null);
    setScreenPreview(null);
    setError("");
    setBusy(true);
    busyRef.current = true;

    const controller = new AbortController();
    abortRef.current = controller;

    let rawReply = "";
    let finalReply = "";

    const updateAssistantMessage = (chunk: string) => {
      if (!isCurrentConversationResponse(
        requestConversationId,
        activeConversationIdRef.current,
      )) return;
      rawReply += chunk;
      finalReply = cleanAssistantText(rawReply);

      setMessages((current) => {
        const next = [...current];

        if (next[assistantMessageIndex]?.role === "assistant") {
          next[assistantMessageIndex] = {
            ...next[assistantMessageIndex],
            content: finalReply,
          };
        }

        messagesRef.current = next;
        return next;
      });
    };

    try {
      await saveConversation(
        updatedMessages,
        requestConversationId,
        activeMoodRef.current,
      );
      if (!isCurrentConversationResponse(
        requestConversationId,
        activeConversationIdRef.current,
      )) return;
      const recentHistory = updatedMessages.slice(-8);
      await streamAgentChat(
        {
          channel: attachedImage ? "vision" : "chat",
          conversationId: requestConversationId,
          sessionId: requestSessionId,
          conversationContext: {
            mood: activeMoodRef.current,
            ...(requestConversation?.summary
              ? { summary: requestConversation.summary }
              : {}),
            ...(requestConversation?.instructions
              ? { instructions: requestConversation.instructions }
              : {}),
          },
          manualSkillId: requestConversation?.manualSkillId ?? null,
          history: recentHistory.slice(0, -1).map((message) => ({
            role: message.role === "user" ? "user" as const : "assistant" as const,
            content: message.content,
          })),
          text: userMessage.content,
          ...(attachedImage
            ? { image: { mimeType: "image/jpeg" as const, data: attachedImage } }
            : {}),
          signal: controller.signal,
          onSkillTrace: (trace) => {
            if (isCurrentConversationResponse(
              requestConversationId,
              activeConversationIdRef.current,
            )) {
              setActiveSkillTrace(trace);
            }
          },
        },
        updateAssistantMessage,
      );

      if (!isCurrentConversationResponse(
        requestConversationId,
        activeConversationIdRef.current,
      )) return;
      finalReply = cleanAssistantText(rawReply);

      if (!finalReply) {
        throw new Error(
          "Ollama returned an empty reply. Check that the selected model is installed and running.",
        );
      }

      const completeConversation: Message[] = [
        ...updatedMessages,
        { role: "assistant", content: finalReply },
      ];

      messagesRef.current = completeConversation;
      setMessages(completeConversation);

      if (voiceEnabled && window.sakuraDesktop?.speakText) {
        void window.sakuraDesktop
          .speakText(finalReply, {
            language: voiceLanguage,
            rate: voiceRate,
          })
          .then((result) => {
            if (!result.ok && result.error) {
              setError(`Lumi voice failed: ${result.error}`);
            }
          })
          .catch((voiceError: unknown) => {
            setError(`Lumi voice failed: ${getErrorMessage(voiceError)}`);
          });
      }

      try {
        const emotion = await chooseLumiEmotion(
          finalReply,
          requestSessionId,
          controller.signal,
        );
        if (!isCurrentConversationResponse(
          requestConversationId,
          activeConversationIdRef.current,
        )) return;
        activeMoodRef.current = emotion;
        setActiveMood(emotion);
        emotionChannelRef.current?.postMessage(emotion);
      } catch (emotionError) {
        if (
          emotionError instanceof DOMException &&
          emotionError.name === "AbortError"
        ) {
          throw emotionError;
        }

        console.warn("[Lumi] Emotion classification failed:", emotionError);
        activeMoodRef.current = "neutral";
        setActiveMood("neutral");
        emotionChannelRef.current?.postMessage("neutral");
      }

      try {
        if (isCurrentConversationResponse(
          requestConversationId,
          activeConversationIdRef.current,
        )) {
          await saveConversation(
            completeConversation,
            requestConversationId,
            activeMoodRef.current,
          );
        }
      } catch (saveError) {
        setError(
          `Lumi replied, but saving failed: ${getErrorMessage(saveError)}`,
        );
      }
    } catch (sendError) {
      if (!isCurrentConversationResponse(
        requestConversationId,
        activeConversationIdRef.current,
      )) return;
      if (
        sendError instanceof DOMException &&
        sendError.name === "AbortError"
      ) {
        return;
      }

      const message = getErrorMessage(sendError);

      setError(
        message.includes("Failed to fetch")
          ? "Couldn't connect to the Lumi agent API. Make sure it is running on port 4319."
          : message,
      );

      const partialReply = cleanAssistantText(rawReply);

      if (partialReply) {
        const partialConversation: Message[] = [
          ...updatedMessages,
          { role: "assistant", content: partialReply },
        ];

        messagesRef.current = partialConversation;
        setMessages(partialConversation);

        try {
          await saveConversation(
            partialConversation,
            requestConversationId,
            activeMoodRef.current,
          );
        } catch (saveError) {
          console.warn("[Lumi] Could not save partial reply:", saveError);
        }
      } else {
        const remaining = messagesRef.current.filter(
          (message, index) =>
            index !== assistantMessageIndex || message.content.length > 0,
        );

        messagesRef.current = remaining;
        setMessages(remaining);
      }
    } finally {
      setBusy(false);
      busyRef.current = false;
      abortRef.current = null;
    }
  }

  async function startNewConversation() {
    if (busyRef.current || conversationActionBusy || !storageReady) return;
    setConversationActionBusy(true);
    try {
      const currentId = activeConversationIdRef.current;
      if (currentId && dirtyConversationIdsRef.current.has(currentId)) {
        await saveConversation(
          messagesRef.current,
          currentId,
          activeMoodRef.current,
        );
      }
      const created = await createStoredConversation(createConversationRecord());
      revisionsRef.current.set(created.id, created.revision);
      setConversations((current) => [created, ...current]);
      activateConversation(created);
    } catch (createError) {
      setError(`Couldn't create a new chat: ${getErrorMessage(createError)}`);
    } finally {
      setConversationActionBusy(false);
    }
  }

  async function switchConversation(conversationId: string) {
    if (
      conversationId === activeConversationIdRef.current ||
      busyRef.current ||
      conversationActionBusy ||
      !storageReady
    ) return;

    setConversationActionBusy(true);
    try {
      const currentId = activeConversationIdRef.current;
      if (currentId && dirtyConversationIdsRef.current.has(currentId)) {
        await saveConversation(
          messagesRef.current,
          currentId,
          activeMoodRef.current,
        );
      }

      const selected = await getStoredConversation(conversationId);
      updateConversationState(selected);
      activateConversation(selected);
    } catch (switchError) {
      setError(`Couldn't switch chats: ${getErrorMessage(switchError)}`);
    } finally {
      setConversationActionBusy(false);
    }
  }

  async function renameCurrentConversation(conversationId: string) {
    if (busyRef.current || conversationActionBusy) return;
    const conversation = conversations.find(({ id }) => id === conversationId);
    if (!conversation) return;
    const title = window.prompt("Rename conversation", conversation.title)?.trim();
    if (!title || title === conversation.title) return;

    setConversationActionBusy(true);
    try {
      const renamed = await renameStoredConversation(
        conversationId,
        revisionsRef.current.get(conversationId) ?? conversation.revision,
        title,
      );
      updateConversationState(renamed);
    } catch (renameError) {
      setError(`Couldn't rename this chat: ${getErrorMessage(renameError)}`);
    } finally {
      setConversationActionBusy(false);
    }
  }

  async function deleteOneConversation(conversationId: string) {
    if (busyRef.current || conversationActionBusy) return;
    const conversation = conversations.find(({ id }) => id === conversationId);
    if (!conversation) return;
    if (!window.confirm(`Delete "${conversation.title}" and its messages? This cannot be undone.`)) {
      return;
    }

    setConversationActionBusy(true);
    try {
      await deleteStoredConversation(
        conversationId,
        revisionsRef.current.get(conversationId) ?? conversation.revision,
      );
      revisionsRef.current.delete(conversationId);
      dirtyConversationIdsRef.current.delete(conversationId);
      window.localStorage.removeItem(`lumi-agent-session:${conversationId}`);
      const remaining = conversations.filter(({ id }) => id !== conversationId);
      setConversations(remaining);

      if (activeConversationIdRef.current === conversationId) {
        activeConversationIdRef.current = null;
        setActiveConversationId(null);
        activeMoodRef.current = "neutral";
        setActiveMood("neutral");
        messagesRef.current = [INITIAL_GREETING];
        setMessages(messagesRef.current);
        window.localStorage.removeItem(ACTIVE_CONVERSATION_KEY);
        const next = selectRestoredConversation(remaining, null);
        if (next) {
          const restored = await getStoredConversation(next.id);
          updateConversationState(restored);
          activateConversation(restored);
        } else {
          const created = await createStoredConversation(createConversationRecord());
          revisionsRef.current.set(created.id, created.revision);
          setConversations([created]);
          activateConversation(created);
        }
      }
    } catch (deleteError) {
      setError(`Couldn't delete this chat: ${getErrorMessage(deleteError)}`);
    } finally {
      setConversationActionBusy(false);
    }
  }

  async function clearConversation() {
    const conversationId = activeConversationIdRef.current;
    if (!conversationId || busyRef.current || conversationActionBusy || !storageReady) return;
    const confirmed = window.confirm(
      "Clear only this conversation's messages and context? This cannot be undone.",
    );
    if (!confirmed) return;

    setConversationActionBusy(true);
    try {
      const cleared = await clearStoredConversation(
        conversationId,
        revisionsRef.current.get(conversationId) ?? 0,
      );
      updateConversationState(cleared);
      const freshMessages = [INITIAL_GREETING];
      messagesRef.current = freshMessages;
      setMessages(freshMessages);
      activeMoodRef.current = "neutral";
      setActiveMood("neutral");
      setInput("");
      setScreenImage(null);
      setScreenPreview(null);
      setError("");
      emotionChannelRef.current?.postMessage("neutral");
    } catch (clearError) {
      setError(`Couldn't clear this chat: ${getErrorMessage(clearError)}`);
    } finally {
      setConversationActionBusy(false);
    }
  }

  // Release screen-sharing and pending requests when the app unmounts.
  useEffect(() => {
    return () => {
      ambientEnabledRef.current = false;

      if (ambientTimeoutRef.current) {
        clearTimeout(ambientTimeoutRef.current);
      }

      ambientStreamRef.current?.getTracks().forEach((track) => track.stop());

      if (ambientVideoRef.current) {
        ambientVideoRef.current.pause();
        ambientVideoRef.current.srcObject = null;
      }

      abortRef.current?.abort();
    };
  }, []);

  return (
    <main className="sakura-app">
      <aside className="conversation-sidebar" aria-label="Conversation history">
        <div className="conversation-sidebar-heading">
          <div>
            <p className="conversation-eyebrow">YOUR CHATS</p>
            <h2>Conversations</h2>
          </div>
          <button
            type="button"
            className="new-conversation-button"
            onClick={() => void startNewConversation()}
            disabled={conversationNavigationDisabled}
          >
            + New Chat
          </button>
        </div>

        <div className="conversation-list">
          {conversations
            .slice()
            .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
            .map((conversation) => (
              <article
                className={`conversation-item ${
                  conversation.id === activeConversationId ? "active" : ""
                }`}
                key={conversation.id}
              >
                <button
                  type="button"
                  className="conversation-select"
                  onClick={() => void switchConversation(conversation.id)}
                  disabled={conversationNavigationDisabled}
                  aria-current={conversation.id === activeConversationId ? "page" : undefined}
                  title={conversationNavigationDisabled && busy ? "Wait for the current reply to finish." : "Open conversation"}
                >
                  <span className="conversation-title">{conversation.title}</span>
                  <span className="conversation-meta">
                    {conversation.mood ?? "neutral"} · {conversation.messages.length} messages
                  </span>
                </button>
                <div className="conversation-item-actions">
                  <button
                    type="button"
                    onClick={() => void renameCurrentConversation(conversation.id)}
                    disabled={conversationNavigationDisabled}
                    aria-label={`Rename ${conversation.title}`}
                    title="Rename"
                  >
                    Rename
                  </button>
                  <button
                    type="button"
                    onClick={() => void deleteOneConversation(conversation.id)}
                    disabled={conversationNavigationDisabled}
                    aria-label={`Delete ${conversation.title}`}
                    title="Delete"
                  >
                    Delete
                  </button>
                </div>
              </article>
            ))}
          {conversations.length === 0 && (
            <p className="conversation-empty">Your saved chats will appear here.</p>
          )}
        </div>
      </aside>

      <section className="chat-shell">
        <header className="app-header">
          <div className="brand">
            <div className="brand-avatar" aria-hidden="true">
              ??
            </div>
            <div>
              <h1>Lumi</h1>
              <p className="active-conversation-label" title={activeConversation?.title}>
                <span className="status-dot" />
                {activeConversation?.title ?? "Local companion"} · {activeMood}
              </p>
              {activeSkillTrace?.selected.length ? (
                <p className="skill-trace-label" title={activeSkillTrace.selected.map(({ reason }) => reason).join("\n")}>
                  {activeConversation?.manualSkillId
                    ? `Skill: ${availableSkills.find(({ id }) => id === activeConversation.manualSkillId)?.name ?? activeConversation.manualSkillId}`
                    : `Skills (automatic): ${activeSkillTrace.selected.map(({ name }) => name.replace(/-/g, " ")).join(", ")}`}
                </p>
              ) : (
                <p className="skill-trace-label">
                  Skill: {activeConversation?.manualSkillId
                    ? availableSkills.find(({ id }) => id === activeConversation.manualSkillId)?.name ?? activeConversation.manualSkillId
                    : "Automatic"}
                </p>
              )}
            </div>
          </div>

          <div className="header-actions">
            <div
              className="display-mode-control"
              role="group"
              aria-label="Character display mode"
            >
              <button
                type="button"
                className={`mode-option ${displayMode === "2d" ? "active" : ""}`}
                aria-pressed={displayMode === "2d"}
                onClick={() => setDisplayMode("2d")}
              >
                Live2D
              </button>
              <button
                type="button"
                className={`mode-option ${displayMode === "sprite" ? "active" : ""}`}
                aria-pressed={displayMode === "sprite"}
                onClick={() => setDisplayMode("sprite")}
              >
                Sprite
              </button>
            </div>

            <span className="local-badge">LOCAL AI</span>

            <button
              type="button"
              className="capture-button"
              onClick={async () => {
                const nextEnabled = !speechBubbleEnabled;
                const bridge = getSpeechBubbleBridge();

                if (bridge) {
                  bridge.setSpeechBubbleEnabled(nextEnabled);
                  setSpeechBubbleEnabled(nextEnabled);
                  return;
                }

                const success = await browserSpeechCommand("set-enabled", {
                  enabled: nextEnabled,
                });

                if (success) {
                  setSpeechBubbleEnabled(nextEnabled);
                  setError("");
                } else {
                  setError(
                    "Couldn't reach Lumi's speech-bubble bridge. Make sure Lumi's desktop app and speech-bubble service are running, then refresh this page.",
                  );
                }
              }}
              aria-pressed={speechBubbleEnabled}
              title="Show or hide Lumi's floating speech bubble"
            >
              {speechBubbleEnabled ? "Bubble ON · Hide" : "Bubble OFF"}
            </button>

            <button
              type="button"
              className="capture-button"
              aria-pressed={voiceEnabled}
              title="Enable or disable OmniVoice for new Lumi replies"
              onClick={() => {
                const nextEnabled = !voiceEnabled;
                setVoiceEnabled(nextEnabled);
                window.localStorage.setItem(
                  "Lumi-voice-enabled",
                  String(nextEnabled),
                );

                if (!nextEnabled) {
                  void window.sakuraDesktop?.stopSpeech();
                }
              }}
            >
              {voiceEnabled ? "Voice ON · Stop" : "Voice OFF"}
            </button>

            <button
              type="button"
              className="capture-button voice-options-button"
              aria-haspopup="dialog"
              aria-expanded={voiceOptionsOpen}
              onClick={() => setVoiceOptionsOpen(true)}
              title="Choose Lumi's speech language and speed"
            >
              Voice Options ?
            </button>

            <button
              type="button"
              className="capture-button"
              onClick={() => {
                if (ambientEnabledRef.current) {
                  stopAmbientMode();
                } else {
                  void startAmbientMode();
                }
              }}
              disabled={ambientStarting || !storageReady}
              aria-pressed={ambientEnabled}
              title="When enabled, Lumi occasionally checks local screenshots and may comment on interesting changes."
            >
              {ambientStarting
                ? "Starting..."
                : ambientEnabled
                  ? "? Ambient ON · Stop"
                  : "Ambient Mode OFF"}
            </button>

            <button
              type="button"
              className="capture-button"
              onClick={() => setMemoryPanelOpen((open) => !open)}
              aria-expanded={memoryPanelOpen}
              title="Review, add, and delete Lumi's saved memories"
            >
              Memories ({memories.length})
            </button>
            <button
              type="button"
              className="capture-button"
              onClick={() => {
                void listAgentSkills()
                  .then((skills) => {
                    setAvailableSkills(skills);
                    setSkillSelectorOpen(true);
                  })
                  .catch((skillError: unknown) => {
                    setError(`Couldn't load installed skills: ${getErrorMessage(skillError)}`);
                  });
              }}
              disabled={busy || conversationActionBusy || !storageReady}
              title="Select a skill for this conversation"
            >
              Skills
            </button>

            <button
              type="button"
              className="clear-button"
              onClick={() => void clearConversation()}
              disabled={conversationNavigationDisabled || !activeConversationId}
              title="Clear only the selected conversation"
            >
              Clear chat
            </button>
          </div>
        </header>

        {skillSelectorOpen && (
          <section className="skill-selector" aria-label="Select a skill">
            <div className="skill-selector-heading">
              <div>
                <h2>Conversation skill</h2>
                <p>Choose instructions to apply to this conversation. Tool permissions do not change.</p>
              </div>
              <button
                type="button"
                onClick={() => setSkillSelectorOpen(false)}
                aria-label="Close skill selector"
              >
                ×
              </button>
            </div>
            <div className="skill-selector-list">
              {availableSkills.map((skill) => (
                <button
                  type="button"
                  className={`skill-selector-item ${
                    activeConversation?.manualSkillId === skill.id ? "active" : ""
                  }`}
                  key={skill.id}
                  onClick={() => {
                    void setManualSkillSelection(skill.id).catch((skillError: unknown) => {
                      setError(`Couldn't select skill: ${getErrorMessage(skillError)}`);
                    });
                  }}
                  disabled={busy || conversationActionBusy}
                  aria-pressed={activeConversation?.manualSkillId === skill.id}
                >
                  <strong>{skill.name}</strong>
                  <span>{skill.description}</span>
                </button>
              ))}
              {availableSkills.length === 0 && (
                <p className="skill-selector-empty">No skills are currently installed.</p>
              )}
            </div>
            <div className="skill-selector-footer">
              <span>
                Active: {activeConversation?.manualSkillId
                  ? availableSkills.find(({ id }) => id === activeConversation.manualSkillId)?.name ?? activeConversation.manualSkillId
                  : "Automatic selection"}
              </span>
              <button
                type="button"
                onClick={() => {
                  void setManualSkillSelection(null).catch((skillError: unknown) => {
                    setError(`Couldn't clear skill selection: ${getErrorMessage(skillError)}`);
                  });
                }}
                disabled={!activeConversation?.manualSkillId || busy || conversationActionBusy}
              >
                Clear selection
              </button>
            </div>
          </section>
        )}

        <div className="privacy-notice">
          <span aria-hidden="true">??</span>
          <span>
            {ambientEnabled
              ? "Ambient Mode is ON. Screen frames are processed by your local vision model and aren't saved as images. Stop anytime."
              : "Your chat and saved memories are stored locally. Screenshots are processed when you capture and send them, or enable Ambient Mode."}
          </span>
        </div>

        {memoryPanelOpen && (
          <section className="memory-panel" aria-label="Lumi's saved memories">
            <div className="memory-panel-header">
              <div>
                <h2>Lumi's Memories</h2>
                <p>
                  Save details you want Lumi to remember across sessions.
                  These notes are stored locally on this PC.
                </p>
              </div>

              <button
                type="button"
                className="clear-button"
                onClick={() => void clearAllMemories()}
                disabled={memoryLoading || memories.length === 0}
              >
                Clear all
              </button>
            </div>

            <form
              className="memory-form"
              onSubmit={(event) => {
                event.preventDefault();
                void addMemory();
              }}
            >
              <textarea
                value={memoryDraft}
                onChange={(event) => setMemoryDraft(event.target.value)}
                placeholder="Example: I'm building Lumi with WPF, React, and Ollama."
                rows={2}
                maxLength={MAX_MEMORY_LENGTH}
                disabled={memoryLoading || memories.length >= MAX_MEMORIES}
                aria-label="New memory"
              />

              <div className="memory-form-footer">
                <span>
                  {memoryDraft.length}/{MAX_MEMORY_LENGTH} characters
                </span>
                <button
                  type="submit"
                  className="send-button"
                  disabled={
                    memoryLoading ||
                    !memoryDraft.trim() ||
                    memories.length >= MAX_MEMORIES
                  }
                >
                  {memoryLoading ? "Saving..." : "Remember this"}
                </button>
              </div>
            </form>

            <div className="memory-list">
              {memories.length === 0 ? (
                <p className="memory-empty">
                  Nothing saved yet. Add a memory above to get started.
                </p>
              ) : (
                memories.map((memory) => (
                  <article className="memory-item" key={memory.id}>
                    <p>{memory.content}</p>

                    <div className="memory-item-footer">
                      <time dateTime={memory.createdAt}>
                        Saved{" "}
                        {new Date(memory.createdAt).toLocaleDateString()}
                      </time>

                      <button
                        type="button"
                        className="clear-button"
                        onClick={() => void deleteMemory(memory.id)}
                        disabled={memoryLoading}
                      >
                        Forget
                      </button>
                    </div>
                  </article>
                ))
              )}
            </div>
          </section>
        )}

        <section className="messages" aria-label="Conversation">
          {!storageReady && (
            <div className="system-message">
              Connecting to Lumi&apos;s local memory...
            </div>
          )}

          {messages.map((message, index) => (
            <article
              className={`message ${
                message.role === "user" ? "user-message" : "assistant-message"
              }`}
              key={`${index}-${message.role}`}
            >
              {message.role === "assistant" && (
                <div className="message-avatar" aria-hidden="true">
                  ??
                </div>
              )}

              <div className="message-content">
                <span className="message-author">
                  {message.role === "user" ? "You" : "Lumi"}
                </span>
                <p>{message.content}</p>
              </div>
            </article>
          ))}

          {busy && (
            <div className="typing-indicator">
              <span />
              <span />
              <small>Lumi is thinking...</small>
            </div>
          )}

          <div ref={bottomRef} />
        </section>

        {error && (
          <div className="error-banner" role="alert">
            <span>{error}</span>
            <button
              type="button"
              onClick={() => setError("")}
              aria-label="Dismiss error"
            >
              ×
            </button>
          </div>
        )}

        <form
          className="composer"
          onSubmit={(event) => {
            event.preventDefault();
            void sendMessage();
          }}
        >
          {screenPreview && (
            <div className="screen-preview">
              <img src={screenPreview} alt="Screenshot attached for Lumi" />
              <div className="screen-preview-details">
                <strong>Screenshot attached</strong>
                <span>
                  Processed by your local vision model when you send.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setScreenImage(null);
                    setScreenPreview(null);
                  }}
                >
                  Remove screenshot
                </button>
              </div>
            </div>
          )}

          <textarea
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                void sendMessage();
              }
            }}
            placeholder="Talk to Lumi... Try /skill or /skills"
            rows={2}
            disabled={busy || !storageReady}
            aria-label="Message Lumi"
          />

          <div className="composer-footer">
            <div className="composer-tools">
              <button
                type="button"
                className="capture-button"
                onClick={() => void captureScreen()}
                disabled={busy || !storageReady}
              >
                ? Capture screen
              </button>
              <span className="keyboard-hint">
                Enter to send · Shift+Enter for new line
              </span>
            </div>

            <button
              type="submit"
              className="send-button"
              disabled={
                busy || !storageReady || (!input.trim() && !screenImage)
              }
            >
              {busy ? "Thinking..." : "Send ?"}
            </button>
          </div>
        </form>

        <footer className="app-footer">
          <span>Lumi · Your PC, your data</span>
          <span>Powered by Ollama</span>
        </footer>
      </section>

      {voiceOptionsOpen && (
        <div
          className="voice-options-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setVoiceOptionsOpen(false);
            }
          }}
        >
          <section
            className="voice-options-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="voice-options-title"
          >
            <div className="voice-options-heading">
              <div>
                <p className="voice-options-eyebrow">OMNIVOICE</p>
                <h2 id="voice-options-title">Voice options</h2>
              </div>
              <button
                type="button"
                className="voice-options-close"
                onClick={() => setVoiceOptionsOpen(false)}
                aria-label="Close voice options"
              >
                ×
              </button>
            </div>

            <label className="voice-option-field">
              Speech language
              <select
                value={voiceLanguage}
                onChange={(event) => {
                  const value = event.target.value;

                  if (!isVoiceLanguage(value)) return;

                  setVoiceLanguage(value);
                  window.localStorage.setItem("Lumi-voice-language", value);
                }}
              >
                <option value="auto">Automatic (detect from reply)</option>
                <option value="ja">Japanese</option>
                <option value="en">English</option>
                <option value="zh">Chinese (Mandarin)</option>
              </select>

              <span className="voice-option-help">
                Automatic chooses Japanese or Chinese for those scripts, and
                English otherwise.
              </span>
            </label>

            <label className="voice-option-field">
              Speaking speed <strong>{voiceRate.toFixed(2)}×</strong>
              <input
                type="range"
                min="0.7"
                max="1.3"
                step="0.05"
                value={voiceRate}
                onChange={(event) => {
                  const value = Number(event.target.value);
                  setVoiceRate(value);
                  window.localStorage.setItem(
                    "Lumi-voice-rate",
                    String(value),
                  );
                }}
              />
              <span className="voice-option-help">
                Lower is slower; higher is faster. Applies to the next reply.
              </span>
            </label>

            <div className="voice-options-footer">
              <span>
                {voiceEnabled ? "Voice is enabled" : "Voice is currently off"}
              </span>
              <button
                type="button"
                className="capture-button"
                onClick={() => setVoiceOptionsOpen(false)}
              >
                Done
              </button>
            </div>
          </section>
        </div>
      )}
    </main>
  );
}

export default function App() {
  const isSpeechBubble =
    new URLSearchParams(window.location.search).get("bubble") === "1";

  if (isSpeechBubble) {
    return <SpeechBubble />;
  }

  return <ChatApp />;
}
