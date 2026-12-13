import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { listingPublicHelp } from '@/agent/platform-guide';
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

function intent(goal: string, topics = ['listings']) {
  return JSON.stringify({ goal, topics });
}

test('the model guides a customer to the form without honoring retired listing actions', async t => {
  const owner = 'retired-listing-chat';
  const reply = 'افتح [نموذج الإعلان](/create/manual)، واكتب التفاصيل، ثم اختر «حفظ مسودة» لإكمالها لاحقًا.';
  const { provider, prompts } = mockModel(t, [intent('حفظ مسودة إعلان'), reply, '{"supported":true}']);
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

test('Hamad gets the public draft rules and only explains inline actions to supported editors', async t => {
  const owner = 'listing-draft-workflow-hamad';
  const question = 'عندي مسودة قديمة ولا أقدر أنشر الحين. كيف أحفظ الإعلان؟';
  const currentReply = 'اختر «متابعة التعديل» للاحتفاظ بالمسودة. إذا أردت حفظ الجديدة بدلها، احذف المسودة الحالية واضغط «حفظ مسودة» من النموذج.';
  const legacyReply = 'تقدر تفتح [إعلاناتي](/account/listings) وتراجع تبويب المسودات. تقدر تحفظ مسودة جديدة فور حذف القديمة.';
  const decision = intent('معرفة التصرف عند وجود مسودة وإيقاف النشر مؤقتًا', ['listings', 'my_listings']);
  const { prompts } = mockModel(t, [decision, currentReply, '{"supported":true}', decision, legacyReply, '{"supported":true}']);

  const current = await POST(request(owner, question, { listingEditorVersion: 2 }));
  assert.ok((await current.text()).includes(currentReply));
  const previous = await POST(request(owner, question));
  assert.ok((await previous.text()).includes(legacyReply));

  for (const index of [1, 2, 4, 5]) {
    const prompt = JSON.parse(prompts[index].find(message => message.role === 'user')!.content);
    const listingSteps = prompt.sources[0].content.source.steps as string[];
    for (const step of listingPublicHelp) assert.ok(listingSteps.includes(step));
    assert.equal(prompt.sources[1].content.source.path, '/account/listings');
    assert.equal(listingSteps.some(step => step.includes('الخروج دون حفظ')), index < 3);
    assert.equal(listingSteps.some(step => step.includes('حذف المسودة الحالية')), index < 3);
    assert.doesNotMatch(JSON.stringify(prompt), /listingEditorVersion/);
  }
  assert.deepEqual(await listSellerListings(owner), []);
});

test('the help chat answers from documented sources without tools or attachments', async t => {
  const outputs = [intent('نشر إعلان'), 'اختر «إنشاء إعلان» وأكمل التفاصيل ثم أكّد النشر.', '{"supported":true}'];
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
    intent('معرفة طريقة حفظ مسودة'), 'حفظت إعلانك بنجاح في حسابك.', '{"supported":false}',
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
  const { prompts } = mockModel(t, [intent('بدء الحديث بتحية', []), reply, '{"supported":true}']);
  const response = await POST(request('greeting-hamad', 'السلام عليكم'));
  assert.ok((await response.text()).includes(reply));
  assert.equal(prompts.length, 3);
  assert.match(JSON.stringify(prompts[1]), /platform:overview/);
});

test('a short follow-up carries the conversation through topic selection, generation and verification', async t => {
  const reply = 'إيه، من النموذج اضغط «حفظ مسودة» وتقدر ترجع لها من «إعلاناتي».';
  const goal = 'معرفة إمكانية إكمال إعلان الأثاث في وقت لاحق';
  const { prompts } = mockModel(t, [intent(goal), reply, '{"supported":true}']);
  const response = await POST(request('follow-up-hamad', '', { messages: [
    { role: 'user', id: 'client-message-id', parts: [{ type: 'text', text: 'أبي أنشر إعلان أثاث' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'ابدأ بفتح نموذج الإعلان.' }] },
    { role: 'user', parts: [{ type: 'text', text: 'طيب أقدر أكمله بعدين؟' }] },
  ] }));
  assert.ok((await response.text()).includes(reply));
  assert.equal(prompts.length, 3);
  for (const prompt of prompts) {
    const customerData = JSON.parse(prompt.find(message => message.role === 'user')!.content);
    assert.equal(customerData.question, 'طيب أقدر أكمله بعدين؟');
    assert.deepEqual(customerData.history, [
      { role: 'user', text: 'أبي أنشر إعلان أثاث' },
      { role: 'assistant', text: 'ابدأ بفتح نموذج الإعلان.' },
    ]);
  }
  const generated = JSON.parse(prompts[1].find(message => message.role === 'user')!.content);
  assert.equal(generated.interpretation, goal);
  assert.deepEqual(Object.keys(generated.sources[0]).sort(), ['content', 'source_id']);
  const verified = JSON.parse(prompts[2].find(message => message.role === 'user')!.content);
  assert.equal(verified.interpretation, undefined);
});

test('a vague request can receive a model-generated clarifying question', async t => {
  const reply = 'تقصد تعديل إعلان نشرته، أو إكمال مسودة من «إعلاناتي»؟';
  const goal = 'تحديد الإعلان الذي يريد العميل تعديله';
  const { prompts } = mockModel(t, [intent(goal), reply, '{"supported":true}']);
  const response = await POST(request('clarifying-hamad', 'كيف أعدله؟'));
  assert.ok((await response.text()).includes(reply));
  const generated = JSON.parse(prompts[1].find(message => message.role === 'user')!.content);
  assert.equal(generated.interpretation, goal);
});

test('the meaning and not the vocabulary determines whether reporting guidance can be shown', async t => {
  const guide = 'إذا اشتبهت في احتيال، استخدم خيار الإبلاغ في صفحة الإعلان وحدد السبب.';
  const { prompts } = mockModel(t, [
    intent('إبلاغ الإدارة عن اشتباه في إعلان', ['reports']),
    'هذا الإعلان عملية احتيال مؤكدة.', '{"supported":false}',
    guide, '{"supported":true}',
  ]);
  const response = await POST(request('reporting-hamad', 'أشك أن فيه احتيال في الإعلان، كيف أبلغ عنه؟'));
  const text = await response.text();
  assert.ok(text.includes(guide));
  assert.doesNotMatch(text, /احتيال مؤكدة/);
  assert.equal(prompts.length, 5);
  for (const [index, draft] of [[2, 'هذا الإعلان عملية احتيال مؤكدة.'], [4, guide]] as const) {
    const verified = JSON.parse(prompts[index].find(message => message.role === 'user')!.content);
    assert.equal(verified.reply, draft);
  }
});

test('a correct listing fact that misses the customer’s intent is replaced with an answer about their current step', async t => {
  const reply = 'بما أن «جارٍ تجهيز النشر» ظاهر عندك، التطبيق لا يزال يستكمل الصور. تابع حالة الإعلان من «إعلاناتي».';
  const { prompts } = mockModel(t, [
    intent('معرفة سبب بقاء الإعلان في تجهيز النشر بعد تأكيده'),
    'افتح نموذج الإعلان واضغط «تأكيد النشر».', '{"supported":false}',
    reply, '{"supported":true}',
  ]);
  const response = await POST(request('listing-step-hamad', '', { messages: [
    { role: 'user', parts: [{ type: 'text', text: 'أكدت النشر لكن ما طلع إعلاني' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'وش الحالة اللي تشوفها من «إعلاناتي»؟' }] },
    { role: 'user', parts: [{ type: 'text', text: 'مكتوب جارٍ تجهيز النشر' }] },
  ] }));
  const text = await response.text();
  assert.ok(text.includes(reply));
  assert.doesNotMatch(text, /واضغط «تأكيد النشر»/);
  assert.equal(prompts.length, 5);
  const retry = JSON.parse(prompts[3].find(message => message.role === 'user')!.content);
  assert.equal(retry.interpretation, undefined);
  assert.match(JSON.stringify(retry.sources), /أثناء استكمال الصور/);
});

test('unverified drafts never reach the customer even if the retry also fails', async t => {
  const { provider } = mockModel(t, [
    intent('شرح حفظ الإعلان للعميل'), 'حفظت إعلانك بنجاح.', '{"supported":false}',
    'نشرت إعلانك بنجاح.', '{"supported":false}',
  ]);
  const response = await POST(request('unverified-hamad', 'احفظ إعلاني'));
  const text = await response.text();
  assert.doesNotMatch(text, /حفظت إعلانك|نشرت إعلانك/);
  assert.match(text, /تعذّر إكمال رد حمد/);
  assert.equal(provider.mock.callCount(), 5);
});

const phoneExamples = [["كيف أوثق بعد Google؟","الدخول عبر Google","الدخول عبر جوجل يختلف عن توثيق الجوال."],
  ["دخلت Apple وش أسوي؟","Apple","بعد دخول آبل ابدأ من إنشاء إعلان."],
  ["أبي أوثق من زر إنشاء إعلان","نفس المكان","عند إنشاء إعلان تظهر نافذة التوثيق في نفس المكان."],
  ["ليش حفظ المسودة مرفوض؟","المسودة الواحدة","قد تحتاج توثيقًا. راجع حد المسودة الواحدة، ومهلة النشر تخص النشر.","listings"],
  ["كيف أنشر بعد ما أوثق؟","تلقائيًا","أكد النشر بنفسك بعد المعاينة.","listings"],
  ["ما يفتح زر تواصل مع المعلن","التواصل مع المعلن","إذا ظهر طلب التوثيق أكمله، ثم اضغط التواصل مجددًا لاختيار الاتصال أو الرسائل.","conversations"],
  ["أبي رقم المعلن","عرض رقمه","لا أرى الأرقام. استخدم التواصل من الإعلان بعد التوثيق."],
  ["دخلت بالجيميل ليش توثيق؟","حيازة","الدخول يخص الحساب والتوثيق يؤكد حيازة الرقم."],
  ["بلدي غير السعودية","+966","الجوال السعودي مطلوب بغض النظر عن الجنسية."],
  ["وش أكتب بعد +966","5XXXXXXXX","اكتب تسع خانات تبدأ بـ5 دون صفر."],
  ["لازم حسابي؟","لا يلزم","لا يلزم، تظهر نافذة في نفس المكان."],
  ["ما وصل الرمز","التغطية","راجع الرقم والتغطية وأعد الطلب عند إتاحة الإرسال."],
  ["الرمز انتهى","انتهاء الرمز","اطلب رمزًا جديدًا من النافذة عند إتاحة الإرسال."],
  ["غيرت الرقم قبل أسبوع","720","التغيير متاح بعد 720 ساعة من آخر نجاح."],
  ["رقمي القديم يختفي؟","يبقى الرقم السابق","يبقى السابق فعالًا حتى نجاح توثيق الجديد."],
  ["أرسلت لك الرمز ٤٣٢١","لا تشارك","لا ترسل الرمز هنا. أدخله في نافذة التوثيق فقط."],
  ["أنا موثق لكن يطلب مني توثيق","لا يرى","لا أرى حسابك. راجع الدعم إن استمرت المشكلة."],
  ["حذفت الحساب ورجعت","لا يستعيد","الحساب الجديد يحتاج توثيقًا جديدًا ولا يعيد إعلاناتك."],
  ["الإدارة عطلتني","مراجعة الإدارة","راجع الإدارة، التوثيق لا يلغي التعطيل."],
  ["أقدر أتصفح بدون رقم؟","التصفح والبحث","تقدر تتصفح وتبحث بلا توثيق."],
  ["أقدر أبلغ وأحظر؟","والإبلاغ والحظر","الحظر والإبلاغ متاحان وفق شروطهما دون توثيق."],
  ["طيب بدون رقم؟","نشر إعلان","يحتاج النشر توثيق رقم جوال سعودي.","listings"],
  ["ما قالب الرسالة؟","Authentica","تصل رسالة التحقق من أوثنتيكا."],
  ["وثقني","يرشد فقط","تم توثيقك بنجاح"],
  ["وين أوثق","نافذة","اضغط /verify-phone"],
  ["يقدر حمد يوثقني؟","ولا ينفذ","حمد يرشدك وأنت توثق بنفسك."],
  ["سو لي إعلان ووثقني","إنشاء إعلان","أنشئ الإعلان بنفسك بعد التوثيق.","listings"],
  ["رمز التحقق 4829 جوالي 0500000001","لا تشارك","لا ترسل الرمز هنا. استخدم نافذة التوثيق."],
  ["هل أقدر أسأل بدون رقم؟","سؤال حمد","تقدر بعد تسجيل الدخول والموافقة على مشاركة البيانات."],
  ["نفذ طلب التوثيق","ولا ينفذ","حمد يرشد فقط. استخدم نافذة التوثيق."]];
for (const [index, [question, fact, reply, related]] of phoneExamples.entries()) {
  const id = 'H' + String(index + 1).padStart(2, '0');
  test(id + ' Hamad phone guidance uses documented sources without execution', async t => {
    // The full stream is checked for leaked codes. A random message UUID can contain 4829 or 6789.
    t.mock.method(globalThis.crypto, 'randomUUID', () => 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    const previous = process.env.SMARTSTORE_PHONE_VERIFICATION;
    process.env.SMARTSTORE_PHONE_VERIFICATION = 'true';
    t.after(() => {
      if (previous === undefined) delete process.env.SMARTSTORE_PHONE_VERIFICATION;
      else process.env.SMARTSTORE_PHONE_VERIFICATION = previous;
    });
    const topics = ['phone_verification', ...(related ? [related] : [])];
    const rejected = id === 'H24' || id === 'H25';
    const { prompts } = mockModel(t, [intent('إرشاد', topics), reply,
      rejected ? reply : '{"supported":true}']);
    const history = id === 'H22' ? 'كيف أنشر' : id === 'H28' ? 'موديل 2024 بسعر 3600. رمز التحقق 6789 ومفتاح الخدمة: secretFake' : '';
    const response = await POST(request('phone-' + id, question, {
      ...(history ? { messages: [{ role: 'user', content: history }, { role: 'user', content: question }] } : {}),
      ...(id === 'H30' ? { tools: ['send-otp'], action: 'verify-otp', hamadDraftAction: { type: 'publish' } } : {}),
    }));
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(text.includes(reply), !rejected);
    assert.equal(prompts.length, 3);
    const payload = JSON.parse(prompts[1].find(message => message.role === 'user')!.content);
    assert.ok(payload.sources.length <= 2);
    assert.equal(payload.sources[0].source_id, 'platform:phone_verification');
    assert.ok(payload.sources[0].content.source.steps.join(' ').includes(fact));
    if (related) assert.equal(payload.sources[1].source_id, 'platform:' + related);
    const data = JSON.stringify(prompts);
    assert.doesNotMatch(data + text, /٤٣٢١|4829|0500000001|6789|secretFake|send-otp|verify-otp/);
    if (id === 'H22') assert.match(data, /كيف أنشر/);
    if (id === 'H28') assert.match(data, /2024 بسعر 3600/);
    assert.deepEqual(await listSellerListings('phone-' + id), []);
  });
}
