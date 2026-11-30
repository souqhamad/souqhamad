import type { UIMessage } from 'ai';

export type ChatInputMessage = {
  role?: unknown;
  id?: unknown;
  content?: unknown;
  parts?: unknown;
};

export function getChatMessageText(message?: ChatInputMessage) {
  if (Array.isArray(message?.parts)) {
    return message.parts
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text).join(' ').trim();
  }
  return typeof message?.content === 'string' ? message.content.trim() : '';
}

export function buildHamadHistory(messages: readonly ChatInputMessage[]) {
  return messages.flatMap((message) => {
    const { role } = message;
    if (role !== 'user' && role !== 'assistant') return [];
    const text = getChatMessageText(message).slice(0, 1_200);
    if (!text) return [];
    return [{ role, text, id: typeof message.id === 'string' ? message.id : undefined }] as const;
  }).slice(-8);
}

const chatContextMessageLimit = 40;
export const chatContextTextLimit = 24_000;

export function chatMessageTextLength(message: unknown): number {
  if (!message || typeof message !== 'object') return 0;
  const { content, parts } = message as { content?: unknown; parts?: unknown };
  return (typeof content === 'string' ? content.length : 0) +
    (Array.isArray(parts) ? parts.reduce((total, part) => total +
      (part?.type === 'text' && typeof part.text === 'string' ? part.text.length : 0), 0) : 0);
}

// Only customer and assistant text enters model context.
export function selectChatContext<T extends { role?: unknown }>(messages: T[]): T[] {
  const selected: T[] = [];
  let textLength = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const rawParts = (message as T & { parts?: UIMessage['parts'] }).parts;
    const parts = Array.isArray(rawParts) ? rawParts : undefined;
    const candidate = parts?.some(part => part?.type !== 'text')
      ? { ...message, parts: parts.filter(part => part?.type === 'text') } : message;
    const length = chatMessageTextLength(candidate);
    if (selected.length && (selected.length >= chatContextMessageLimit || textLength + length > chatContextTextLimit)) break;
    selected.unshift(candidate);
    textLength += length;
  }
  while (selected.length && selected[0].role !== 'user') selected.shift();
  return selected;
}
