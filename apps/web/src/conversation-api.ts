export type ConversationMood =
  | "neutral"
  | "happy"
  | "pout"
  | "shy"
  | "smug"
  | "surprised"
  | "sparkle";

export type ConversationMessage = {
  role: "user" | "assistant";
  content: string;
};

export type Conversation = {
  id: string;
  title: string;
  messages: ConversationMessage[];
  createdAt?: string;
  updatedAt?: string;
  mood?: ConversationMood;
  summary?: string | null;
  instructions?: string | null;
  manualSkillId?: string | null;
  revision: number;
};

export type ConversationPatch = {
  title?: string;
  messages?: ConversationMessage[];
  mood?: ConversationMood;
  summary?: string | null;
  instructions?: string | null;
  manualSkillId?: string | null;
};

const STORAGE_URL = "http://127.0.0.1:4317/api/conversations";

async function readError(response: Response): Promise<never> {
  let message = `Storage server returned HTTP ${response.status}.`;
  try {
    const body = await response.json() as { error?: unknown };
    if (typeof body.error === "string") message = body.error;
  } catch {
    // Keep the HTTP status when the server does not return JSON.
  }
  throw new Error(message);
}

async function readConversationResponse(response: Response): Promise<Conversation> {
  if (!response.ok) return readError(response);
  const body = await response.json() as { conversation?: Conversation };
  if (!body.conversation || typeof body.conversation.id !== "string") {
    throw new Error("Storage server returned an invalid conversation.");
  }
  return body.conversation;
}

export async function listConversations(): Promise<Conversation[]> {
  const response = await fetch(STORAGE_URL);
  if (!response.ok) return readError(response);
  const store = await response.json() as {
    version?: unknown;
    conversations?: unknown;
  };
  if (store.version !== 1 || !Array.isArray(store.conversations)) {
    throw new Error("The conversation storage format is invalid.");
  }
  return (store.conversations as Omit<Conversation, "revision">[]).map(
    (conversation) => ({
      ...conversation,
      revision: Number.isSafeInteger(
        (conversation as Conversation).revision,
      )
        ? (conversation as Conversation).revision
        : 0,
    }),
  );
}

export async function getConversation(id: string): Promise<Conversation> {
  return readConversationResponse(
    await fetch(`${STORAGE_URL}/${encodeURIComponent(id)}`),
  );
}

export async function createConversation(
  conversation: Omit<Conversation, "revision">,
): Promise<Conversation> {
  return readConversationResponse(await fetch(STORAGE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(conversation),
  }));
}

export async function updateConversation(
  id: string,
  expectedRevision: number,
  patch: ConversationPatch,
): Promise<Conversation> {
  return readConversationResponse(await fetch(
    `${STORAGE_URL}/${encodeURIComponent(id)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision, ...patch }),
    },
  ));
}

export async function renameConversation(
  id: string,
  expectedRevision: number,
  title: string,
): Promise<Conversation> {
  return readConversationResponse(await fetch(
    `${STORAGE_URL}/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision, title }),
    },
  ));
}

export async function clearConversation(
  id: string,
  expectedRevision: number,
): Promise<Conversation> {
  return readConversationResponse(await fetch(
    `${STORAGE_URL}/${encodeURIComponent(id)}/clear`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision }),
    },
  ));
}

export async function deleteConversation(
  id: string,
  expectedRevision: number,
): Promise<void> {
  const response = await fetch(`${STORAGE_URL}/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expectedRevision }),
  });
  if (!response.ok) return readError(response);
}
