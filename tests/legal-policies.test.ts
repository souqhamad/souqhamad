import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { getPlatformHelp } from '@/agent/platform-guide';
import { appConfig } from '@/app/app-config';
import { isPublicLegalPath, publicLegalLinks } from '@/lib/platform/legal-routes';
import { platformPolicies, platformSupportEmail } from '@/lib/platform/policies';

function readProjectFile(...segments: string[]) {
  return readFileSync(join(process.cwd(), ...segments), 'utf8');
}

test('registration agreement explicitly accepts platform policies', () => {
  const agreementPage = readProjectFile('app', 'commission-agreement', 'page.tsx');

  assert.match(agreementPage, /شروط الاستخدام/);
  assert.match(agreementPage, /سياسة الخصوصية/);
  assert.match(agreementPage, /سياسة الإعلانات/);
  assert.match(agreementPage, /سياسة رسوم المنصة/);
  assert.match(agreementPage, /أقر باطلاعي وموافقتي على السياسات الأربع/);
  assert.match(agreementPage, /رسوم المنصة 1% من قيمة البيع المكتمل عبر سوق حمد/);
  for (const href of ['/terms', '/privacy', '/listing-policy', '/commission-policy']) {
    assert.match(
      agreementPage,
      new RegExp(`href="${href.replace(/\//g, '\\/')}"[\\s\\S]{0,160}prefetch=\\{false\\}`),
    );
  }
});

test('customers and Hamad share the official escalation channel and the scope of protected evidence', () => {
  assert.ok(appConfig.metadata.title.startsWith('سوق حمد |'));
  assert.ok(appConfig.metadata.description.includes('سوق حمد'));
  assert.equal(appConfig.metadata.keywords[0], 'سوق حمد');
  for (const source of [platformPolicies.terms, platformPolicies.listings, platformPolicies.privacy, getPlatformHelp('reports').source]) {
    const body = JSON.stringify(source);
    assert.ok(body.includes(platformSupportEmail));
    assert.match(body, /فأبلغ الجهة المختصة مباشرة ولا تنتظر ردنا/);
    assert.match(body, /لا ترسل رموز التحقق/);
    assert.match(body, /وراسل سوق حمد على support@souqhamad\.com/);
  }
  const privacy = JSON.stringify(platformPolicies.privacy);
  assert.match(privacy, /حالة توثيق الجوال وتاريخه وتاريخ إنشاء كل حساب وحالته/);
  assert.match(privacy, /طبوعة أو إلكترونية محدّدة النطاق/);
  assert.match(privacy, /لا يمنح تقديم بلاغ صاحبه حق الحصول على بيانات الطرف الآخر/);
  assert.match(JSON.stringify(platformPolicies.listings), /الممارسات الممنوعة/);
  for (const guidance of [platformPolicies.listings, getPlatformHelp('reports').source]) {
    const text = JSON.stringify(guidance);
    assert.match(text, /الإعلان أو المحادثة/);
    assert.doesNotMatch(text, /المحادثة أو (المستخدم|الحساب|المعلن)/);
  }
});

test('privacy distinguishes automatic title suggestions from consent to Hamad messages', () => {
  const privacyPage = readProjectFile('app', 'privacy', 'page.tsx');

  assert.match(privacyPage, /platformPolicies\.privacy/);
  const policy = JSON.stringify(platformPolicies.privacy);
  assert.match(policy, /مزودي خدمة موثوقين/);
  assert.match(policy, /خدمة خارجية للذكاء الاصطناعي/);
  assert.match(policy, /دون طلب موافقة منفصلة/);
  assert.match(policy, /يمكنك اختيار التصنيف يدويًا من نموذج الإعلان/);
  assert.match(policy, /يطلب التطبيق موافقتك/);
  assert.match(policy, /في محادثة حمد/);
  assert.match(policy, /رفض المشاركة أو سحب الموافقة من حسابي/);
  assert.doesNotMatch(policy, /DeepSeek|ديب\s*سيك|Cloudinary|Render/i);
});

test('documented policy help limits Hamad to documented help and keeps review decisions human', () => {
  const terms = getPlatformHelp('terms').source;
  assert.strictEqual(terms, platformPolicies.terms);
  assert.match(JSON.stringify(terms), /يوفر الموقع الرسمي روابط تنزيل التطبيقات والسياسات والدعم/);
  assert.doesNotMatch(JSON.stringify(terms), /عبر الموقع وتطبيقات/);
  const role = JSON.stringify(platformPolicies.terms.sections.find(section => section.title === 'دور حمد والمراجعة'));
  assert.match(role, /يجيب حمد عن أسئلة استخدام المنصة/);
  assert.doesNotMatch(role, /تجهيز مسودات/);
  assert.match(role, /المساعدة الموثقة/);
  assert.match(role, /البحث عن المنتجات والمقارنة والتسعير والتفاوض ليست خدمات يقدمها حمد/);
  assert.match(role, /ينفذ المستخدم النشر/);
  assert.match(role, /يراجع المشرفون البلاغات/);

  const listings = JSON.stringify(getPlatformHelp('listing_policy').source);
  assert.match(listings, /يتخذ المشرفون قرارات اعتماد الإعلان أو رفضه/);
  assert.match(listings, /ضوابط الرفع والملكية وقرارات المشرفين نافذة/);
  assert.doesNotMatch(listings, /قبول الإعلان آليًا/);
});

test('mobile privacy explains optional device access and current data processing', () => {
  const privacy = JSON.stringify(getPlatformHelp('privacy').source);
  assert.match(privacy, /Android وiPhone/);
  assert.match(privacy, /الكاميرا/);
  assert.match(privacy, /ترفع الصور التي تختار إرسالها إلى الخادم/);
  assert.match(privacy, /لا يرسل الإحداثيات إلى الخادم أو يحفظها/);
  assert.match(privacy, /اختيار المدينة يدويًا/);
  assert.match(privacy, /إشعارات الجهاز اختيارية/);
  assert.match(privacy, /سجل محادثات حمد المحلي/);
  assert.ok(privacy.includes(platformSupportEmail));
  assert.doesNotMatch(privacy, /لتقديم البحث أو المقارنة|مقارنة المنتجات/);
});

test('deletion policy provides the native action and independent support path with qualified retention', () => {
  const deletion = JSON.stringify(getPlatformHelp('deletion').source);
  assert.match(deletion, /حسابي ← تعديل حسابي ← حذف الحساب/);
  assert.match(deletion, /أكد الطلب داخل التطبيق/);
  assert.match(deletion, /دون إعادة تنزيل التطبيق/);
  assert.ok(deletion.includes(platformSupportEmail));
  assert.match(deletion, /لا تنفذ حذف الحساب من الموقع/);
  assert.match(deletion, /عند وجود أدلة محمية أو سجلات رسوم، يعطل الحساب/);
  assert.match(deletion, /الرسوم المستحقة وسجل التسويات السابقة/);
  assert.match(deletion, /تحذف اشتراكات إشعارات الحساب ورموز إشعارات أجهزته في الحالتين/);
  assert.match(deletion, /30 يومًا بعد إغلاقها/);
  assert.match(deletion, /إتلاف الأدلة ليس آليًا/);
  assert.match(deletion, /لا يضمن إزالة كل نسخة من التخزين المنفصل/);
  assert.doesNotMatch(deletion, /إعدادات الحساب أو إدارة الحساب|إذا كان الخيار متاحًا/);
});

test('both customer notices distinguish the start of each 30-day retention window', () => {
  for (const policy of [platformPolicies.privacy, platformPolicies.deletion]) {
    const text = JSON.stringify(policy);
    assert.match(text, /إثبات الرقم السابق لمدة 30 يومًا من نجاح التغيير/);
    assert.match(text, /30 يومًا من تاريخ حذف الحساب/);
    assert.match(text, /30 يومًا بعد إغلاقها/);
    assert.match(text, /حجز نظامي/);
    assert.doesNotMatch(text, /مدة موحدة|180 يومًا/);
  }
});

test('the privacy notice describes message-based cleanup and protected data', () => {
  const text = JSON.stringify(platformPolicies.privacy);
  assert.match(text, /تبدأ المحادثة عند نجاح إرسال أول رسالة/);
  assert.match(text, /ما دام الإعلان منشورًا، مهما طالت مدة الخمول وحتى لو أخفاها الطرفان/);
  assert.match(text, /عند إيقاف الإعلان مؤقتًا، تصبح المحادثة مؤهلة للحذف بعد 30 يومًا من آخر رسالة أُرسلت بنجاح/);
  assert.match(text, /إذا أُعيد نشر الإعلان قبل حذف المحادثة، نحتفظ بها طوال فترة النشر/);
  assert.match(text, /عند بيع الإعلان أو رفضه أو حذفه، تصبح محادثاته مؤهلة للحذف التلقائي بعد 30 يومًا من تاريخ تغيّر حالة الإعلان أو من تاريخ آخر رسالة ناجحة، أيهما أحدث/);
  assert.match(text, /الخالية من الرسائل مؤهلة للحذف بعد 30 يومًا من إنشائها/);
  assert.doesNotMatch(text, /تُحذف المحادثات التي لا ترتبط ببلاغ بعد/);
  assert.match(text, /سواء أخفاها أحد الطرفين أم لم يخفها أي منهما/);
  assert.match(text, /وتعيد الرسالة الجديدة بدء المدة/);
  assert.match(text, /يحمي بلاغ المحادثة محادثته المقصودة وحدها/);
  assert.match(text, /تُحفظ أدلة البلاغات طوال فتح القضية/);
  assert.match(text, /كما يحميها التقييد الإداري أو الأدلة/);
  assert.match(text, /لا تُحذف بيانات البيع أو السجلات المالية تلقائيًا/);
});

test('public legal navigation includes every canonical policy and matches paths exactly', () => {
  assert.deepEqual(publicLegalLinks, Object.values(platformPolicies).map(policy => ({
    href: policy.path, label: policy.title,
  })));
  for (const { href } of publicLegalLinks) {
    assert.equal(isPublicLegalPath(href), true);
    assert.equal(isPublicLegalPath(`${href}/private`), false);
  }
  for (const path of ['/', '/account', '/privacy-extra', '/admin']) {
    assert.equal(isPublicLegalPath(path), false);
  }
});
