import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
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

function mockModel(t: TestContext, outputs: string[]) {
  const prompts: Array<{ role: string; content: string }[]> = [];
  const provider = t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.tools, undefined);
    const content = outputs[prompts.length];
    assert.notEqual(content, undefined, 'Unexpected model call');
    prompts.push(payload.messages);
    return Response.json({ id: 'help', object: 'chat.completion', created: 1, model: 'test-model',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  });
  return { prompts, provider };
}

test('the model guides a customer to the form without honoring retired listing actions', async t => {
  const owner = 'retired-listing-chat';
  const reply = 'افتح [نموذج الإعلان](/create/manual)، واكتب التفاصيل، ثم اختر «حفظ مسودة» لإكمالها لاحقًا.';
  const { provider, prompts } = mockModel(t, ['{"topics":["listings"]}', reply, '{"supported":true}']);
  const response = await POST(request(owner, 'أنشئ لي مسودة إعلان', {
    creationMethod: 'chat', beginDraftWithHamad: true, hamadDraftCards: true,
    hamadDraftAction: { type: 'list' },
  }));
  assert.equal(response.status, 200);
  assert.ok((await response.text()).includes(reply));
  assert.equal(provider.mock.callCount(), 3);
  for (const prompt of prompts) assert.doesNotMatch(JSON.stringify(prompt), /hamadDraftAction|creationMethod|beginDraftWithHamad/);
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
  const corrected = 'اختر «حفظ مسودة» من نموذج الإعلان، وستجدها لاحقًا في «إعلاناتي».';
  const { provider, prompts } = mockModel(t, [
    '{"topics":["listings"]}', 'حفظت إعلانك بنجاح في حسابك.', '{"supported":false}',
    corrected, '{"supported":true}',
  ]);
  const response = await POST(request(owner, 'كيف أحفظ الإعلان في حسابي؟'));
  const text = await response.text();
  assert.doesNotMatch(text, /حفظت إعلانك/);
  assert.ok(text.includes(corrected));
  assert.equal(provider.mock.callCount(), 5);
  assert.match(JSON.stringify(prompts[3]), /previous draft could not be verified/);
  assert.deepEqual(await listSellerListings(owner), []);
});

test('a greeting without a help topic still gets a model reply', async t => {
  const reply = 'وعليكم السلام! وش تحب تعرف عن سوق حمد؟';
  const { prompts } = mockModel(t, ['{"topics":[]}', reply, '{"supported":true}']);
  const response = await POST(request('greeting-hamad', 'السلام عليكم'));
  assert.ok((await response.text()).includes(reply));
  assert.equal(prompts.length, 3);
  assert.match(JSON.stringify(prompts[1]), /platform:overview/);
});

test('a short follow-up carries the conversation through topic selection, generation and verification', async t => {
  const reply = 'إيه، من النموذج اضغط «حفظ مسودة» وتقدر ترجع لها من «إعلاناتي».';
  const { prompts } = mockModel(t, ['{"topics":["listings"]}', reply, '{"supported":true}']);
  const response = await POST(request('follow-up-hamad', '', { messages: [
    { role: 'user', parts: [{ type: 'text', text: 'أبي أنشر إعلان أثاث' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'ابدأ بفتح نموذج الإعلان.' }] },
    { role: 'user', parts: [{ type: 'text', text: 'طيب أقدر أكمله بعدين؟' }] },
  ] }));
  assert.ok((await response.text()).includes(reply));
  assert.equal(prompts.length, 3);
  for (const prompt of prompts) {
    const customerData = JSON.parse(prompt.find(message => message.role === 'user')!.content);
    assert.equal(customerData.question, 'طيب أقدر أكمله بعدين؟');
    assert.deepEqual(customerData.history.map(({ role, text }: { role: string; text: string }) => [role, text]), [
      ['user', 'أبي أنشر إعلان أثاث'], ['assistant', 'ابدأ بفتح نموذج الإعلان.'],
    ]);
  }
});

test('a vague request can receive a model-generated clarifying question', async t => {
  const reply = 'تقصد تعديل إعلان نشرته، أو إكمال مسودة من «إعلاناتي»؟';
  mockModel(t, ['{"topics":["listings"]}', reply, '{"supported":true}']);
  const response = await POST(request('clarifying-hamad', 'كيف أعدله؟'));
  assert.ok((await response.text()).includes(reply));
});

test('unverified drafts never reach the customer even if the retry also fails', async t => {
  const { provider } = mockModel(t, [
    '{"topics":["listings"]}', 'حفظت إعلانك بنجاح.', '{"supported":false}',
    'نشرت إعلانك بنجاح.', '{"supported":false}',
  ]);
  const response = await POST(request('unverified-hamad', 'احفظ إعلاني'));
  const text = await response.text();
  assert.doesNotMatch(text, /حفظت إعلانك|نشرت إعلانك/);
  assert.match(text, /تعذّر إكمال رد حمد/);
  assert.equal(provider.mock.callCount(), 5);
});
