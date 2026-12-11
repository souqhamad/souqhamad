import assert from 'node:assert/strict';
import test from 'node:test';
import { marketplaceTextAnalyzer } from '@/agent/marketplace/text-understanding';
import {
  classifyMarketplaceIntent, getAuthRequiredResponse,
} from '@/agent/marketplace/policy';
import { evaluateConversationMessageSafety, containsDirectContactDetails } from '@/agent/marketplace/message-safety';
import { textAnalysis } from './helpers/text-understanding';

test('intent classification consumes model output and retains authentication requirements', t => {
  for (const intent of ['create_listing', 'open_conversation', 'delete_listing', 'send_message'] as const) {
    t.mock.method(marketplaceTextAnalyzer, 'peek', () => textAnalysis({ intent }));
    const actual = classifyMarketplaceIntent('customer request');
    assert.equal(actual.intent, intent);
    assert.equal(actual.requiresAuth, true);
    assert.equal(actual.requiresConfirmation, true);
  }
  t.mock.method(marketplaceTextAnalyzer, 'peek', () => null);
  assert.equal(classifyMarketplaceIntent('unknown request').intent, 'general_info');
  assert.equal(classifyMarketplaceIntent('unknown request').requiresAuth, false);
});

test('permitted contact coordination stays available', t => {
  t.mock.method(marketplaceTextAnalyzer, 'peek', () => textAnalysis());
  const message = 'Inspection coordination: 0501234567';
  assert.equal(evaluateConversationMessageSafety(message).decision, 'allow');
  assert.deepEqual(evaluateConversationMessageSafety(message).reasons, []);
  assert.equal(containsDirectContactDetails(message), true);
});

test('auth guidance retains its frontend-renderable sign-in marker', () => {
  assert.match(getAuthRequiredResponse('ar'), /\[\[SMARTSTORE_GOOGLE_AUTH_REQUIRED\]\]/);
  assert.equal(getAuthRequiredResponse('en'), getAuthRequiredResponse('ar'));
});
