import { Fragment } from 'react';
import { displayValue } from '@/components/admin/record-details';
import { userReportReasonLabels } from '@/lib/admin/report-kind';
import type { PrintRow as Row } from '@/lib/admin/evidence-print';
import { formatAttributeLabel, formatAttributeValue } from '@/lib/marketplace/listing-presentation';

const reasons: Record<string,string> = {
  ...userReportReasonLabels, prohibited_item: 'منتج أو محتوى غير مسموح', fraud: 'احتيال أو نصب',
  counterfeit: 'منتج مقلّد', wrong_category: 'تصنيف غير صحيح', misleading_images: 'صور مضلّلة',
  abusive_content: 'محتوى مسيء', abuse: 'إساءة', spam: 'محتوى مزعج', other: 'سبب آخر',
};
const decisions: Record<string,string> = {
  review: 'توثيق المراجعة', dismiss: 'رفض البلاغ', warn: 'تحذير إداري', restrict: 'تقييد التواصل',
  close_conversation: 'إغلاق المحادثة', review_report: 'مراجعة البلاغ', dismiss_report: 'رفض البلاغ',
  warn_user: 'تحذير إداري', restrict_conversation: 'تقييد التواصل',
  'case.opened':'حفظ البلاغ', 'case.viewed':'عرض ملف الأدلة', 'case.print_prepared':'إعداد خطاب رسمي',
  'case.download_prepared':'تجهيز ملف التنزيل', 'case.related_viewed':'طلب محادثات أخرى',
  evidence_extend:'تمديد الاحتفاظ', evidence_hold:'تعليق الإتلاف', evidence_release:'رفع تعليق الإتلاف',
  evidence_retry:'إعادة محاولة الحفظ', 'case.owner_disposal_authorized':'اعتماد الإتلاف', 'case.admin_disposal_authorized':'اعتماد الإتلاف',
  'asset.viewed':'عرض مرفق', 'notification.viewed':'قراءة الإشعار',
  'Report.update':'تغيير حالة البلاغ','UserReport.update':'تغيير حالة البلاغ',
};
const statuses: Record<string,string> = {
  open:'مفتوح',reviewed:'تمت المراجعة',dismissed:'مرفوض',closed:'مغلق',active:'نشط',
  disabled:'معطّل إداريًا',self:'مغلق بطلب العميل',deleted:'محذوف',rejected:'مرفوض',
  published:'منشور',sold:'مباع',draft:'مسودة',paused:'متوقف',pending:'معلّق',
  submitting:'جارٍ تجهيز النشر',bid:'على السوم',negotiable:'قابل للتفاوض',
};
const value = (v: unknown) => typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
const label = (map: Record<string,string>, key: unknown) => Object.hasOwn(map,value(key)) ? map[value(key)] : '';
export function reasonLabel(v: unknown) {
  return label(reasons,v) || (/\p{Script=Arabic}/u.test(value(v)) ? value(v) : '');
}
const dateFormat = new Intl.DateTimeFormat('ar-SA-u-ca-gregory', { dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Riyadh' });
export function caseDate(v: unknown) {
  const time = value(v);
  const parsed = Date.parse(/^\d{4}-\d\d-\d\dT[\d:.]+$/.test(time) ? time+'Z' : time);
  return Number.isFinite(parsed) ? dateFormat.format(parsed) : '';
}
function Facts({ items }: { items: [string,unknown][] }) {
  return <dl className="grid gap-1.5">{items.filter(([,v])=>value(v)).map(([k,v],i)=>
    <div key={i} className="grid min-w-0 grid-cols-[minmax(5rem,28%)_1fr] gap-3 border-b border-current/10 py-1">
      <dt className="font-medium opacity-80">{k}</dt>
      <dd className="min-w-0 whitespace-pre-wrap wrap-anywhere"><bdi>{value(v)}</bdi></dd>
    </div>)}</dl>;
}

export function People({ rows }: { rows: Row[] }) {
  return <>{rows.map((p,i) => <article key={i}>
    <h3 className="font-bold">{value(p.role)}</h3>
    <Facts items={[[ 'الاسم',p.name ],['البريد الإلكتروني',p.email],['رقم الجوال',p.phoneNumber],
      ['توثيق الجوال',typeof p.phoneVerified === 'boolean' ? p.phoneVerified ? 'موثّق' : 'غير موثّق' : ''],
      ['تاريخ التوثيق',p.phoneVerified === true && caseDate(p.phoneVerifiedAt)],
      ['إنشاء الحساب',caseDate(p.accountCreatedAt)],['حالة الحساب',label(statuses,p.accountStatus)]]} />
  </article>)}</>;
}

export function Ad({ row }: { row: Row }) {
  const attributes: [string,string][] = [];
  for (const [key,v] of Object.entries(row.attributes ?? {})) {
    const title = formatAttributeLabel(key);
    if (title === 'تفصيل إضافي' || v == null || typeof v === 'object') continue;
    const text = typeof v === 'boolean' ? v ? 'نعم' : 'لا' : formatAttributeValue(key,v);
    if (text && !['غير محددة','غير محدد'].includes(text)) attributes.push([title,text]);
  }
  return <Facts items={[[ 'العنوان',row.title ],['الحالة',label(statuses,row.status)],
    ['نشر الإعلان',caseDate(row.firstPublishedAt)],['إنشاء الإعلان',caseDate(row.createdAt)],
    ['التصنيف',row.category && displayValue(row.category,'category')],['المدينة',row.city],
    ['السعر',label(statuses,row.priceMode) || (typeof row.price === 'number' ? row.price.toLocaleString('ar-SA')+' ريال' : '')],
    ['حالة السلعة',row.condition && displayValue(row.condition,'condition')],['الوصف',row.description],...attributes]} />;
}

export function Submission({ row }: {row: Row}) {
  return <Facts items={[[ 'تاريخ البلاغ',caseDate(row.createdAt) ],['السبب',reasonLabel(row.reason)],
    ['نص البلاغ',row.details],['حالة البلاغ',label(statuses,row.status)],
    ['القرار',label(decisions,row.resolution)],['تاريخ القرار',caseDate(row.resolvedAt)]]} />;
}

export function Messages({ rows }: {rows: Row[]}) {
  return <>{rows.map((m,i)=><article className="min-w-0 border-b border-current/10 py-2" key={i}>
    <div className="flex flex-wrap justify-between gap-1"><strong>{value(m.sender)}</strong><time>{caseDate(m.createdAt)}</time></div>
    <p className="whitespace-pre-wrap wrap-anywhere"><bdi>{value(m.body)}</bdi> <bdi>{value(m.phoneNumber)}</bdi></p>
  </article>)}</>;
}

export function History({ rows }: {rows: Row[]}) {
  return <>{rows.map((r,i) => {
    const action = label(decisions,r.resolution) || label(decisions,r.action);
    if (!action) return null;
    return <Fragment key={i}><article className="flex flex-wrap items-baseline justify-between gap-2 border-b border-current/10 py-2">
      <p>{[action,label(statuses,r.listingStatus) && 'الإعلان '+label(statuses,r.listingStatus),label(statuses,r.to),
        value(r.actor),value(r.reason),value(r.authority),value(r.reference),value(r.purpose)].filter(Boolean).join(' · ')}</p>
      <time>{caseDate(r.createdAt)}</time>
    </article></Fragment>;
  })}</>;
}
