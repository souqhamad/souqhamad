import { Fragment } from 'react';
import { accountLabels } from '@/lib/admin/account-status';
import { userReportReasonLabels } from '@/lib/admin/report-kind';
import { formatMarketplaceCategory } from '@/lib/marketplace/categories';
import { SaudiRiyalAmount } from '@/components/saudi-riyal-amount';

const labels: Record<string, string> = {
  title: 'العنوان',
  description: 'الوصف',
  price: 'السعر',
  category: 'التصنيف',
  city: 'المدينة',
  status: 'الحالة',
  name: 'الاسم',
  email: 'البريد الإلكتروني',
  phoneNumber: 'رقم التواصل',
  phoneVerified: 'حالة توثيق الجوال',
  phoneVerifiedAt: 'تاريخ توثيق الجوال',
  accountCreatedAt: 'تاريخ إنشاء الحساب',
  accountStatus: 'حالة الحساب وقت البلاغ',
  authority: 'الجهة الطالبة',
  reference: 'مرجع الطلب',
  purpose: 'غرض الطلب',
  reason: 'السبب',
  details: 'تفاصيل البلاغ',
  resolution: 'نتيجة المراجعة',
  createdAt: 'تاريخ الإنشاء',
  updatedAt: 'آخر تحديث',
  resolvedAt: 'تاريخ المعالجة',
  closedAt: 'تاريخ الإغلاق',
  retainUntil: 'الاحتفاظ حتى',
  legalHold: 'تعليق الإتلاف',
  days: 'الأيام',
  action: 'الإجراء',
  condition: 'حالة المنتج',
  priceMode: 'طريقة السعر',
  views: 'المشاهدات',
  messageCount: 'الرسائل',
  favoriteCount: 'مرات الحفظ',
  firstPublishedAt: 'أول نشر',
  commissionAmount: 'مبلغ العمولة',
  productValue: 'قيمة البيع',
  commissionRatePercent: 'نسبة العمولة',
  paidAt: 'تاريخ السداد',
  before: 'قبل الإجراء',
  after: 'بعد الإجراء',
  previous: 'السابق',
  next: 'الجديد',
  role: 'الصلاحية',
  message: 'الرسالة',
  isEnabled: 'مفعّلة',
  expiresAt: 'انتهاء الصلاحية',
  count: 'العدد',
  total: 'الإجمالي',
  scope: 'نطاق العملية',
  removed: 'السجلات المحذوفة',
  listing: 'الإعلان',
  report: 'البلاغ',
  participants: 'الأطراف',
  commissions: 'العمولات',
  phoneUpdatedAt: 'تحديث رقم التواصل',
  verifiedAt: 'تاريخ توثيق الرقم',
  deletedAt: 'تاريخ تعطيل الحساب',
};
const values: Record<string, string> = {
  open: 'مفتوحة',
  closed: 'مغلقة',
  reviewed: 'تمت المراجعة',
  dismissed: 'مرفوض',
  submitting: 'جارٍ تجهيز النشر',
  published: 'منشور',
  pending: 'بانتظار المراجعة',
  draft: 'مسودة',
  paused: 'متوقف',
  rejected: 'مرفوض',
  sold: 'مباع',
  deleted: 'محذوف',
  used: 'مستعمل',
  new: 'جديد',
  like_new: 'شبه جديد',
  damaged: 'متضرر',
  other: 'أخرى',
  paid: 'مدفوعة',
  due: 'مستحقة',
  waived: 'معفاة',
  disputed: 'متنازع عليها',
  pending_amount: 'بانتظار تحديد المبلغ',
  user: 'عميل',
  admin: 'مدير',
  owner: 'مالك المنصة',
  moderator: 'مشرف',
  review: 'توثيق المراجعة',
  ...userReportReasonLabels,
  fraud: 'احتيال',
  spam: 'محتوى مزعج',
};

export function recordLabel(key: string) {
  return Object.hasOwn(labels, key) ? labels[key] : key;
}

export function displayValue(value: unknown, field?: string): string {
  if (value == null || value === '') return 'غير مسجل';
  if (field === 'phoneVerified' && typeof value === 'boolean') return value ? 'موثّق' : 'غير موثّق';
  if (typeof value === 'boolean') return value ? 'نعم' : 'لا';
  if (typeof value === 'string') {
    if (field === 'accountStatus' && Object.hasOwn(accountLabels, value))
      return accountLabels[value as keyof typeof accountLabels];
    if (
      (field?.endsWith('At') || field === 'retainUntil') &&
      /^\d{4}-\d{2}-\d{2}T/.test(value) &&
      !Number.isNaN(Date.parse(value))
    ) {
      return new Intl.DateTimeFormat('ar-SA', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'Asia/Riyadh',
      }).format(new Date(value));
    }
    if (field === 'category') return formatMarketplaceCategory(value);
    if (
      field === 'reason' &&
      !Object.hasOwn(userReportReasonLabels, value) && !['fraud', 'spam'].includes(value)
    )
      return value;
    return field &&
      [
        'status',
        'condition',
        'category',
        'role',
        'resolution',
        'reason',
      ].includes(field) &&
      Object.hasOwn(values, value)
      ? values[value]
      : value;
  }
  return String(value);
}

export function TechnicalDetails({
  value,
  title = 'التفاصيل التقنية',
}: {
  value: unknown;
  title?: string;
}) {
  return (
    <details className="admin-technical">
      <summary>{title}</summary>
      <pre dir="ltr">{JSON.stringify(value, null, 2)}</pre>
    </details>
  );
}

export function RecordDetails({
  value,
  empty = 'لا توجد بيانات إضافية.',
  depth = 0,
  field,
}: {
  value: unknown;
  empty?: string;
  depth?: number;
  field?: string;
}) {
  if (value == null)
    return (
      <p className="text-sm text-muted-foreground">
        {field ? 'غير مسجل' : empty}
      </p>
    );
  if (field && ['price', 'productValue', 'commissionAmount'].includes(field) &&
      (typeof value === 'number' || (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)))) {
    return <SaudiRiyalAmount amount={Number(value)} />;
  }
  if (typeof value !== 'object')
    return (
      <span className="whitespace-pre-wrap break-words">
        {displayValue(value, field)}
      </span>
    );
  if (depth >= 4) return <TechnicalDetails value={value} />;
  if (Array.isArray(value))
    return value.length ? (
      <div className="grid min-w-0 gap-3">
        {value.map((item, index) => (
          <div key={index} className="min-w-0 border-s-2 ps-3">
            <RecordDetails value={item} depth={depth + 1} />
          </div>
        ))}
      </div>
    ) : (
      <p className="text-sm text-muted-foreground">{empty}</p>
    );
  const entries = Object.entries(value);
  const readable = entries.filter(([key]) => Object.hasOwn(labels, key));
  const technical = Object.fromEntries(
    entries.filter(([key]) => !Object.hasOwn(labels, key)),
  );
  return (
    <div className="grid min-w-0 gap-3">
      {readable.length > 0 && (
        <dl className="admin-data-list">
          {readable.map(([key, item]) => (
            <Fragment key={key}>
              <dt>{labels[key]}</dt>
              <dd>
                <RecordDetails value={item} depth={depth + 1} field={key} />
              </dd>
            </Fragment>
          ))}
        </dl>
      )}
      {Object.keys(technical).length > 0 && (
        <TechnicalDetails value={technical} />
      )}
      {entries.length === 0 && (
        <p className="text-sm text-muted-foreground">{empty}</p>
      )}
    </div>
  );
}

export function evidenceEventLabel(action: string) {
  const actions: Record<string, string> = {
    'notification.viewed': 'الاطلاع على إشعار البلاغ للجميع',
    'case.opened': 'فتح القضية',
    'case.viewed': 'عرض القضية',
    'case.print_prepared': 'إعداد نسخة للطباعة لطلب رسمي',
    'case.owner_disposal_authorized': 'اعتماد المالك إتلاف الأدلة',
    'case.disposed': 'إتلاف الأدلة',
    'asset.viewed': 'عرض صورة محفوظة',
    'asset.stored': 'حفظ صورة',
    'asset.failed': 'تعذّر حفظ صورة',
    evidence_retry: 'إعادة محاولة حفظ الوسائط',
    evidence_extend: 'تمديد مدة الاحتفاظ',
    evidence_hold: 'تعليق الإتلاف',
    evidence_release: 'رفع تعليق الإتلاف',
    evidence_dispose: 'طلب إتلاف الأدلة',
    'UserReport.update': 'تحديث بلاغ حساب أو محادثة',
    'Report.update': 'تحديث بلاغ إعلان',
    'User.update': 'تحديث بيانات أحد الأطراف',
    'Listing.update': 'تحديث الإعلان',
    'ListingImage.insert': 'إضافة صورة إلى الإعلان',
    'ListingImage.delete': 'حذف صورة من الإعلان',
    'ListingImage.update': 'تحديث صورة الإعلان',
    'Conversation.update': 'تحديث المحادثة',
    'ConversationMessage.insert': 'رسالة جديدة بعد حفظ البلاغ',
    'ConversationMessage.update': 'تحديث رسالة',
    'ConversationMessage.delete': 'حذف رسالة',
    'Commission.update': 'تحديث الرسوم',
  };
  return Object.hasOwn(actions, action)
    ? actions[action]
    : 'إجراء مسجّل في القضية';
}
