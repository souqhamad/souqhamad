import { createUIMessageStream, createUIMessageStreamResponse, type UIMessage } from 'ai';
import { getDeepseekApiKey } from '@/agent/deepseek-provider';
import { getAuthRequiredResponse } from '@/agent/marketplace/policy';
import { getRequestContentLength, rejectOversizedRequest } from '@/lib/api/request-size';
import { getAuthSession } from '@/lib/auth/session';
import { chatServiceUnavailableMessage } from '@/lib/chat-response-safety';
import { reserveChatGeneration } from '@/lib/chat/admission';
import { buildHamadHistory, chatContextTextLimit, chatMessageTextLength, getChatMessageText, selectChatContext, type ChatInputMessage } from '@/lib/chat/context';
import { parseChatConversationId } from '@/lib/chat/conversation';
import { answerPlatformQuestion } from '@/lib/chat/hamad-platform-help';
import { aiConsentRequiredResponse, hasAiSharingConsent } from '@/lib/platform/ai-consent';
import { checkChatRateLimit } from '@/lib/rate-limit';

const maxChatRequestBytes = 256 * 1024;

type ChatRequest = {
  messages?: unknown;
  chatOwnerId?: unknown;
  chatConversationId?: unknown;
  listingEditorVersion?: unknown;
};

function textResponse(generate: () => Promise<string>, release: () => Promise<void> = async () => {}) {
  return createUIMessageStreamResponse({
    stream: createUIMessageStream<UIMessage>({
      execute: async ({ writer }) => {
        try {
          const id = 'hamad-' + crypto.randomUUID();
          writer.write({ type: 'start', messageId: id });
          writer.write({ type: 'text-start', id });
          writer.write({ type: 'text-delta', id, delta: await generate() });
          writer.write({ type: 'text-end', id });
          writer.write({ type: 'finish', finishReason: 'stop' });
        } finally {
          await release();
        }
      },
      onError: () => chatServiceUnavailableMessage,
    }),
  });
}

export async function POST(request: Request) {
  if ((getRequestContentLength(request) ?? 0) > maxChatRequestBytes) {
    return new Response('حجم طلب المحادثة أكبر من الحد المسموح.', { status: 413 });
  }
  const session = getAuthSession(request);
  if (!session) return textResponse(async () => getAuthRequiredResponse('ar'));
  // Read-only help. Action-shaped fields are ignored, never forwarded to tools.
  if (!hasAiSharingConsent(request)) return aiConsentRequiredResponse();

  const retryAfterSeconds = await checkChatRateLimit(`user:${session.user.id}`);
  if (retryAfterSeconds !== null) {
    return new Response('Too many requests. Please try again shortly.', {
      status: 429,
      headers: { 'Retry-After': retryAfterSeconds.toString() },
    });
  }
  const oversized = await rejectOversizedRequest(request, maxChatRequestBytes, 'حجم طلب المحادثة أكبر من الحد المسموح.');
  if (oversized) return oversized;

  const body = await request.json().catch(() => null) as ChatRequest | null;
  if (!Array.isArray(body?.messages)) return new Response('طلب المحادثة غير صالح.', { status: 400 });
  if (body.chatOwnerId !== undefined && body.chatOwnerId !== session.user.id) {
    return new Response('تغيّر حساب الدخول. افتح المحادثة من جديد.', { status: 409 });
  }
  if (body.chatConversationId !== undefined && !parseChatConversationId(body.chatConversationId)) {
    return new Response('معرّف المحادثة غير صالح.', { status: 400 });
  }

  const messages = selectChatContext(body.messages.filter((message): message is ChatInputMessage =>
    Boolean(message) && typeof message === 'object'));
  const latest = messages.findLast(message => message.role === 'user');
  if (chatMessageTextLength(latest) > chatContextTextLimit) {
    return new Response('الرسالة أطول من الحد المسموح.', { status: 413 });
  }
  const question = getChatMessageText(latest);
  if (!latest || !question) return new Response('أرسل رسالة نصية لبدء المحادثة.', { status: 400 });
  if (!getDeepseekApiKey()) return textResponse(async () => chatServiceUnavailableMessage);

  const admission = await reserveChatGeneration(session);
  if (admission.response) return admission.response;
  return textResponse(
    () => answerPlatformQuestion(question, buildHamadHistory(messages.slice(0, messages.lastIndexOf(latest))),
      request.signal, body.listingEditorVersion === 2),
    admission.release,
  );
}
