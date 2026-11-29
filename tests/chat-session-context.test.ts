import assert from 'node:assert/strict';
import test from 'node:test';
import type { UIMessage } from 'ai';
import { chatContextTextLimit, chatMessageTextLength, selectChatContext } from '@/lib/chat/context';
import { clearChatSessionState, readChatSessionState, setChatSessionOwner, writeChatSessionState } from '@/lib/chat/session-state';

function turn(index: number, text = 'context'): UIMessage {
  return { id: `turn-${index}`, role: index % 2 ? 'assistant' : 'user', parts: [{ type: 'text', text }] };
}

test('chat snapshots survive navigation only for their owner and are invalidated by logout', () => {
  setChatSessionOwner('first');
  const state = { messages: [turn(0)], photos: ['private-photo'] };
  writeChatSessionState('first', state);
  assert.deepEqual(readChatSessionState('first'), state);
  assert.equal(readChatSessionState('second'), null);
  setChatSessionOwner(null);
  assert.equal(readChatSessionState('first'), null);
  writeChatSessionState('first', state);
  setChatSessionOwner('second');
  assert.equal(readChatSessionState('second'), null);
  writeChatSessionState('first', state);
  assert.equal(readChatSessionState('second'), null, 'a stale request cannot populate another account cache');
  setChatSessionOwner('first');
  assert.equal(readChatSessionState('first'), null, 'signing in again does not restore a pre-logout snapshot');
  clearChatSessionState();
  setChatSessionOwner(null);
});

test('long chat requests keep recent complete turns without deleting visible history or changing the latest ID', () => {
  const history = Array.from({ length: 101 }, (_, index) => turn(index));
  const context = selectChatContext(history);
  assert.equal(history.length, 101);
  assert.equal(context.length, 39);
  assert.equal(context[0].role, 'user');
  assert.equal(context.at(-1)?.id, 'turn-100');
  assert.equal(context.at(-1), history.at(-1));
});

test('context fits the existing text budget and does not hide an oversized latest customer request', () => {
  const context = selectChatContext(Array.from({ length: 31 }, (_, index) => turn(index, 'x'.repeat(1500))));
  assert.ok(context.reduce((total, message) => total + chatMessageTextLength(message), 0) <= chatContextTextLimit);
  const oversized = turn(0, 'x'.repeat(chatContextTextLimit + 1));
  assert.equal(selectChatContext([oversized])[0], oversized);
});
