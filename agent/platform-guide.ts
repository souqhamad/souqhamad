import { officialRequests, platformPolicies, retentionDays, securityReportDetails, securityReportGuidance } from '@/lib/platform/policies';
import { marketplaceCategoryDefinitions } from '@/lib/marketplace/categories';
import { marketplaceCategoryOptionGroups } from '@/lib/marketplace/category-options';
import { getMaxListingsPerSeller, listingPublicationWindowMessage } from '@/agent/marketplace/listing-limits';
import { getMaxListingImagesPerListing } from '@/agent/marketplace/listing-image-limits';

export const platformHelpTopics = ['overview', 'phone_verification', 'account', 'listings', 'my_listings', 'listing_media', 'search', 'conversations', 'favorites', 'reports', 'notifications', 'follows', 'support', 'commissions', 'terms', 'privacy', 'listing_policy', 'deletion'] as const;
type HelpTopic = typeof platformHelpTopics[number];
type Workflow = { path: string; title: string; steps: string[] };

export const listingPublicHelp = [
  listingPublicationWindowMessage,
  'تقدر تفتح نموذج الإعلان وتعاينه خلال المهلة. لحفظه دون نشره، اضغط «حفظ مسودة» أسفل المعاينة.',
  'يسمح الحساب بمسودة واحدة. تقدر تعدّل مسودتك من «إعلاناتي ← المسودات»، أو تحذفها وتحفظ مسودة أخرى فورًا.',
  'إذا أردت الاحتفاظ بمسودتك الحالية، تقدر تنشر الإعلان الجديد بعد انتهاء المهلة مع بقاء المسودة محفوظة.',
];

const listingEditorHelp = [
  'عند منع النشر داخل المعاينة، اختر «العودة للتعديل» حتى ترجع إلى النموذج ببياناته وصوره. الحفظ من زر «حفظ مسودة» أسفل المعاينة.',
  'إذا رفض الحفظ لأن لديك مسودة أخرى، يعرض التنبيه اسمها إن كان موجودًا. اختر «متابعة التعديل» للاحتفاظ بها، أو أكّد «حذف المسودة الحالية» ثم اضغط «حفظ مسودة» من نفس النموذج لحفظ الإعلان الجديد.',
  'تبقى بيانات الإعلان الجديد وصوره في النموذج عند متابعة التعديل أو حذف المسودة السابقة. تأكيد «الخروج دون حفظ» يتجاهل المدخلات غير المحفوظة وتبقى أي مسودة محفوظة.',
];

const phoneHelp = [
  'الدخول عبر Google أو Apple يخص الحساب. توثيق الجوال يثبت حيازة الرقم لحماية التعاملات، ويكفي مرة لنفس الحساب ما دام الرقم موثقًا.',
  'إذا كان الرقم غير موثق تظهر نافذة في نفس المكان عند إنشاء إعلان أو حفظ مسودة أو نشر إعلان جديد، وعند التواصل مع المعلن أو عرض رقمه أو بدء محادثة أو إرسال رسالة أو مشاركة رقم. لا يلزم فتح حسابي، وهو خيار إضافي لإدارة الرقم.',
  'أدخل جوالاً سعوديًا بعد البادئة الثابتة ‎+966، تسع خانات تبدأ بـ5 بالشكل ‎5XXXXXXXX دون صفر أو مفتاح آخر. الشرط يخص الرقم وحده ولا يثبت الجنسية ولا يتطلب نفاذ.',
  'أدخل رمز SMS من Authentica في نافذة التوثيق داخل التطبيق فقط. لا تشارك الرمز مع حمد أو الموظفين أو في أي محادثة. إرسال الرسالة وحده لا يكمل التوثيق.',
  'بعد النجاح ارجع لنفس الإجراء وأكّده بنفسك. لا يتم الحفظ أو النشر أو إرسال الرسالة تلقائيًا. تبقى شروط النشر والمسودة الواحدة والحظر سارية.',
  'التصفح والبحث وقراءة الإعلان متاحة دون توثيق الجوال. التفاعل والإبلاغ والحظر تتطلب توثيق الجوال. سؤال حمد يتطلب تسجيل الدخول والموافقة على مشاركة البيانات مع الذكاء الاصطناعي فقط.',
  'تغيير الرقم من حسابي يتطلب دخولًا حديثًا بعد مرور 30 يومًا كاملة (720 ساعة) من آخر توثيق ناجح. يبقى الرقم السابق فعالًا حتى توثيق الرقم الجديد بنجاح.',
  'إذا لم تصل الرسالة راجع الرقم والتغطية والرسائل. إذا رفض الرمز راجع إدخاله. عند انتهاء الرمز اطلب رمزًا جديدًا من النافذة حين يُتاح الإرسال. عند استمرار المشكلة تواصل مع الدعم.',
  `مدة الاحتفاظ بإثبات الرقم السابق ${retentionDays} يومًا من نجاح التغيير، وبأرشيف الحساب ${retentionDays} يومًا من حذفه. قد تمتد المدة لحماية الأدلة والحقوق المالية.`,
  'الحساب الجديد بعد الحذف الذاتي يحتاج توثيقًا جديدًا ولا يستعيد الإعلانات القديمة. تعطيل الإدارة يتطلب مراجعة الإدارة ولا يلغيه التوثيق.',
  'حمد يرشد فقط ولا يرى رقمك أو حالة حسابك أو موعد أهليتك أو نتيجة الإرسال ولا ينفذ التوثيق أو يفتح النافذة.',
];

const workflows: Partial<Record<HelpTopic, Workflow>> = {
  phone_verification: { path: '/account', title: 'توثيق الجوال', steps: phoneHelp },
  overview: { path: '/', title: 'سوق حمد', steps: ['منصة لعرض الإعلانات والتواصل بين المستخدمين. حمد يجيب عن أسئلتك حول استخدام المنصة وسياساتها.'] },
  account: { path: '/account', title: 'حسابي', steps: ['افتح «حسابي» لإدارة بياناتك وإعلاناتك ومفضلتك وإعدادات الحساب.', 'من إعدادات الحساب تقدر تعدّل بياناتك وصورة حسابك. ومن قسم «المظهر» تقدر تختار الوضع الفاتح أو الداكن أو مظهر النظام.', 'يتطلب استخدام حمد تسجيل الدخول بأحد مزودي الدخول المتاحين. لا تشارك بيانات الدخول داخل المحادثة.'] },
  listings: { path: '/create/manual', title: 'إضافة إعلان', steps: [
    'اختر «إنشاء إعلان»، وأدخل التفاصيل والصور في نموذج الإعلان.',
    'افتح «معاينة الإعلان» وراجع التفاصيل، ثم اضغط «نشر الإعلان» و«تأكيد النشر» عندما يُسمح بالنشر.',
    ...listingPublicHelp,
    'تظهر «جارٍ تجهيز النشر» لصاحب الإعلان أثناء استكمال الصور بعد تأكيد النشر.',
    'تابع حالة الإعلان أو عدّله من «إعلاناتي».',
  ] },
  my_listings: { path: '/account/listings', title: 'إعلاناتي', steps: [
    'افتح «إعلاناتي» وتصفّح الإعلانات حسب حالتها. افتح تبويب «المسودات» لإكمال المسودة المحفوظة أو حذفها.',
    'افتح خيارات الإعلان لإدارته حسب حالته. تقدر تعدّل البيانات، أو توقف إعلانًا منشورًا، أو تستأنف إعلانًا متوقفًا، أو تحذفه بتأكيد الحذف.',
    'استخدم «تم البيع» عندما تتم الصفقة. تطبّق رسوم المنصة حسب سياسة العمولة.',
  ] },
  listing_media: { path: '/account/listings', title: 'صور وفيديو الإعلان', steps: [
    'أضف الصور من نموذج الإعلان. استخدم الكاميرا أو اختر الصور من الجهاز حسب الخيارات المتاحة.',
    'افتح تفاصيل إعلانك المنشور. إذا ظهر «إرفاق فيديو»، تقدر تختار مقطعًا أو تصوّره حسب الخيارات المتاحة، ثم تقصّه وتعاينه قبل الإرسال.',
    'يمكنك استبدال الفيديو الحالي أو حذفه من الخيارات الظاهرة في تفاصيل إعلانك.',
  ] },
  search: { path: '/', title: 'البحث في السوق', steps: ['من الصفحة الرئيسية، اكتب اسم المنتج أو رقم الإعلان في خانة «ابحث عن إعلان».', 'استخدم تصفية الإعلانات لاختيار المدينة أو التصنيف أو الحالة أو نطاق السعر حسب الفئة، ثم افتح الإعلان من النتائج.', 'من التفاصيل تقدر تستعرض الصور وتشارك الإعلان أو تنسخ رقمه من الخيار الظاهر.'] },
  conversations: { path: '/conversations', title: 'محادثاتي', steps: ['افتح تفاصيل الإعلان ثم استخدم زر التواصل المتاح للتواصل مع المعلن بنفسك.', 'تابع المحادثات من محادثاتي. حمد لا يفتح محادثة ولا يرسل رسائل نيابةً عنك.', 'إذا قيّدت الإدارة التواصل بينكما، لا يمكن لأي منكما مسح المحادثات بينكما أو حذف رسائلها.', 'سوق حمد لا يحتفظ بأموال البيع بين الأطراف ولا يضمن التحويلات المباشرة.'] },
  favorites: { path: '/favorites', title: 'المفضلة', steps: ['استخدم زر المفضلة المتاح للإعلان بنفسك، ثم افتح المفضلة لمراجعة الإعلانات المحفوظة.', 'حمد يشرح الخطوات فقط ولا يضيف أو يزيل المفضلة.'] },
  reports: { path: '/listing-policy', title: 'البلاغات', steps: ['افتح الإعلان أو المحادثة التي حدثت فيها المشكلة، ثم اختر الإبلاغ وحدد السبب وأرسل البلاغ بنفسك.', 'يظهر «تم الإبلاغ» ما دام بلاغك مفتوحًا على الإعلان أو المحادثة نفسها. يمكنك تقديم بلاغ جديد بعد إغلاق البلاغ.', 'تراجع الإدارة البلاغات وفق صلاحياتها والسياسات. حمد لا يقدم بلاغًا ولا يقرر نتيجته ولا يضمن وقتًا للرد.', securityReportGuidance, securityReportDetails, officialRequests] },
  notifications: { path: '/notifications', title: 'الإشعارات', steps: ['افتح حسابي ثم الإشعارات للاطلاع على سجل إشعارات حسابك.', 'افتح الإشعار المطلوب أو استخدم خيارات الحذف المتاحة بنفسك. لا يستطيع حمد قراءة إشعاراتك أو حذفها.'] },
  follows: { path: '/account/follows', title: 'قائمة المتابعة', steps: ['افتح حسابي ثم قائمة المتابعة للاطلاع على المتابعين ومن تتابعهم ومتابعة الإعلانات المشابهة.', 'تغييرات المتابعة والتقييمات والبلاغات تتم من الخيارات المتاحة في واجهة المستخدم، وليس عن طريق حمد.'] },
  support: { path: '/privacy', title: 'الدعم والمعلومات غير المتاحة', steps: ['راجع وسائل التواصل المنشورة في سياسة الخصوصية. لا يطلع حمد على حالة طلب دعم أو بلاغ أو قرار إدارة خاص بحسابك.', 'إذا لم توجد إجابة موثقة فلا تخمّن السبب أو السياسة أو النتيجة، ولا تعد العميل بتعويض أو استثناء أو موعد.'] },
};

const policiesByTopic: Partial<Record<HelpTopic, (typeof platformPolicies)[keyof typeof platformPolicies]>> = {
  commissions: platformPolicies.commissions, terms: platformPolicies.terms,
  privacy: platformPolicies.privacy, listing_policy: platformPolicies.listings,
  deletion: platformPolicies.deletion,
};

export function getPlatformHelp(topic: HelpTopic, supportsInlineDrafts = false) {
  const base = workflows[topic];
  const enabled = process.env.SMARTSTORE_PHONE_VERIFICATION === 'true';
  const workflow = topic === 'phone_verification' && !enabled
    ? { ...workflows.account!, steps: ['لم يُفعّل توثيق الجوال في هذه النسخة. لا تفترض توفر نافذة أو خدمة تحقق.'] }
    : enabled && base && ['account', 'listings', 'conversations', 'my_listings'].includes(topic)
      ? { ...base, steps: [...base.steps, phoneHelp[1], phoneHelp[4]] } : base;
  const source = topic === 'listings' && workflow
    ? { ...workflow, steps: [...workflow.steps, ...(supportsInlineDrafts ? listingEditorHelp : [])] }
    : policiesByTopic[topic] ?? workflow;
  if (!source) throw new Error('Unsupported platform help topic');
  return {
    status: 'documented' as const,
    source,
    ...(['listings', 'search'].includes(topic) ? { catalog: marketplaceCategoryDefinitions.map(category => ({ ...category, ...marketplaceCategoryOptionGroups[category.id] })), catalogRules: 'التصنيف ثم البراند أو النوع. السيارات فقط تتيح اختيار السيارة التابعة للبراند، دون سنوات أو فئات تجهيز. لا توجد قائمة براندات للملابس ولا قسم مفقودات. الاختيار اختياري ويستخدم في تصفية الإعلانات.' } : {}),
    ...(topic === 'support' ? { relatedPolicies: [platformPolicies.privacy] } : {}),
    ...(['listings', 'listing_media'].includes(topic) ? { configuredLimits: { listingsPerSeller: getMaxListingsPerSeller(), imagesPerListing: getMaxListingImagesPerListing() } } : {}),
    rules: 'Use only these documented facts. Answer directly without appending links by default. When a page link is needed, cite only the exact root-relative source path in Arabic (such as /account/listings), never a full domain or external URL. These are public platform documents, not personal account data. Do not infer private account status, payment details, exceptions, guarantees or unlisted features. Explain uncertainty honestly; never invent a policy, URL or support channel. Hamad explains documented platform usage only.',
  };
}
