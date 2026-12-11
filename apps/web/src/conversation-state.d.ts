export type ConversationStateRecord = {
  id: string;
  title: string;
  updatedAt?: string;
};

export function createConversationRecord(options?: {
  id?: string;
  now?: string;
}): {
  id: string;
  title: string;
  messages: [];
  createdAt: string;
  updatedAt: string;
  mood: "neutral";
  manualSkillId: null;
};

export function selectRestoredConversation<T extends ConversationStateRecord>(
  conversations: T[],
  lastActiveId: string | null,
): T | null;

export function getOrCreateAgentSessionId(
  conversationId: string,
  storage: Pick<Storage, "getItem" | "setItem">,
): string;

export function isCurrentConversationResponse(
  responseConversationId: string,
  activeConversationId: string | null,
): boolean;

export function parseSkillCommand(input: string):
  | { type: "list" }
  | { type: "selector" }
  | { type: "off" }
  | { type: "select"; name: string }
  | null;

export function findSkillByName<T extends { id: string; name: string }>(
  skills: T[],
  requestedName: string,
): T | undefined;

export function skillLookupErrorMessage(name: string): string;

export function buildMemorySaveRequest(
  revision: number,
  memories: readonly unknown[],
): { version: 1; expectedRevision: number; memories: readonly unknown[] };

export function classifyMemorySaveResponse(
  status: number,
  payload: { revision?: number } | null,
):
  | { kind: "conflict" }
  | { kind: "error"; status: number }
  | { kind: "saved"; revision: number | null };
