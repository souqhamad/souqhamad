import assert from 'node:assert/strict';
import test from 'node:test';
import { POST } from '@/app/api/chat/route';
import { listSellerListings } from '@/agent/marketplace/repository';
import { createSessionCookie } from '@/lib/auth/session';
import { aiConsentHeader, aiSharingConsent } from '@/lib/platform/ai-consent';

function request(owner: string, text: string, legacy: Record<string, unknown> = {}) {
  return new Request('http://localhost/api/chat', {
    method: 'POST',
    headers: { cookie: createSessionCookie({ id: owner, email: owner + '@example.test' }),
      'content-type': 'application/json', [aiConsentHeader]: aiSharingConsent.version },
    body: JSON.stringify({ messages: [{ role: 'user', parts: [{ type: 'text', text }] }], ...legacy }),
  });
}

test('a retired creation request is routed to the listing form without writing', async t => {
  const owner = 'retired-listing-chat';
  const provider = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected model call'); });
  const response = await POST(request(owner, 'أنشئ لي مسودة إعلان', {
    creationMethod: 'chat', beginDraftWithHamad: true, hamadDraftCards: true,
    hamadDraftAction: { type: 'list' },
  }));
  assert.equal(response.status, 200);
  assert.match(await response.text(), /\/create\/manual/);
  assert.equal(provider.mock.callCount(), 0);
  assert.deepEqual(await listSellerListings(owner), []);
});

test('the help chat answers from documented sources without tools or attachments', async t => {
  const outputs = ['{"topics":["listings"]}', 'اختر «إنشاء إعلان» وأكمل التفاصيل ثم أكّد النشر.', '{"supported":true}'];
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.tools, undefined);
    if (calls !== 1) assert.deepEqual(payload.response_format, { type: 'json_object' });
    assert.doesNotMatch(JSON.stringify(payload), /private-image-marker/);
    if (calls === 1) assert.match(JSON.stringify(payload), /platform:listings/);
    return Response.json({ id: 'help', object: 'chat.completion', created: 1, model: 'test-model',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: outputs[calls++] } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  });
  const response = await POST(request('documented-listing-help', '', {
    messages: [{ role: 'user', parts: [
      { type: 'text', text: 'كيف أنشر إعلانًا؟' },
      { type: 'file', mediaType: 'image/png', url: 'private-image-marker' },
    ] }],
  }));
  assert.match(await response.text(), /أكّد النشر/);
  assert.equal(calls, 3);
  assert.deepEqual(await listSellerListings('documented-listing-help'), []);
});

test('a fabricated success reply from the model cannot report or create a listing', async t => {
  const owner = 'fabricated-listing-result';
  const outputs = ['{"topics":["listings"]}', 'حفظت إعلانك بنجاح في حسابك.', '{"supported":false}'];
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.tools, undefined);
    return Response.json({ id: 'fabricated-success', object: 'chat.completion', created: 1, model: 'test-model',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: outputs[calls++] } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  });
  const response = await POST(request(owner, 'كيف أحفظ الإعلان في حسابي؟'));
  const text = await response.text();
  assert.doesNotMatch(text, /حفظت إعلانك/);
  assert.match(text, /ما عندي معلومة موثقة/);
  assert.equal(calls, 3);
  assert.deepEqual(await listSellerListings(owner), []);
});
