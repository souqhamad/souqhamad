'use client';

import { Fragment, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Image from 'next/image';
import { Printer, X } from 'lucide-react';
import { Button } from '@ui/button';
import { displayValue, evidenceEventLabel, recordLabel } from '@/components/admin/record-details';
import { printSections, sectionKeys, type PrintPacket, type PrintRow, type PrintSection } from '@/lib/admin/evidence-print';
import styles from './evidence-print.module.css';

const fields: Record<string, string> = {
  id: 'المعرّف', listingId: 'معرّف الإعلان', reporterId: 'المبلّغ', targetUserId: 'المبلّغ عنه',
  buyerId: 'الطرف المهتم', sellerId: 'المعلن', senderId: 'المرسل', body: 'نص الرسالة',
  conversationId: 'معرّف المحادثة', actorId: 'المنفّذ', resolvedBy: 'المعالج', adminId: 'المسؤول',
  captureStatus: 'حالة الحفظ', type: 'النوع', attributes: 'السمات', metadata: 'بيانات إضافية',
  payload: 'تفاصيل الحدث', byteLength: 'الحجم بالبايت', mediaType: 'نوع الملف', sha256: 'SHA-256',
  isPrimary: 'الصورة الرئيسية', reasons: 'الأسباب', compliance: 'المراجعة', source: 'المصدر',
};
const dateTime = new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', {
  dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Riyadh',
});

function fieldValue(key: string, value: unknown, depth = 0) {
  if (key === 'payload' && value === null) return 'التفاصيل غير مدرجة في هذه النسخة';
  if (depth < 2 && value && typeof value === 'object' && !Array.isArray(value) &&
      ['payload', 'before', 'after', 'metadata'].includes(key)) {
    return Object.keys(value).length ? <Fields row={value as PrintRow} depth={depth + 1} /> : 'لا توجد بيانات إضافية';
  }
  if (value && typeof value === 'object') return <pre dir="auto">{JSON.stringify(value, null, 2)}</pre>;
  if (typeof value === 'string' && (key.endsWith('At') || key === 'retainUntil') && /^\d{4}-\d\d-\d\dT/.test(value)) {
    // PostgreSQL emits UTC timestamps without an offset for timestamp columns.
    const timestamp = new Date(/(Z|[+-]\d\d:\d\d)$/.test(value) ? value : value + 'Z');
    if (Number.isFinite(timestamp.getTime())) return dateTime.format(timestamp);
  }
  if (key === 'captureStatus') return value === 'complete' ? 'مكتمل' : 'غير مكتمل';
  if (key === 'status' && value === 'stored') return 'محفوظ';
  if (key === 'status' && value === 'sent') return 'مرسلة';
  if (key === 'phoneVerified' && value == null) return 'تعذّر الجزم وقت الحفظ';
  return <bdi>{displayValue(value, key)}</bdi>;
}

function Fields({ row, depth = 0 }: { row: PrintRow; depth?: number }) {
  return <dl>{Object.entries(row).map(([key, value]) => (
    <Fragment key={key}>
      <dt>{Object.hasOwn(fields, key) ? fields[key] : recordLabel(key)}</dt>
      <dd>{fieldValue(key, value, depth)}</dd>
    </Fragment>
  ))}</dl>;
}

function Records({ title, rows, heading }: {
  title: string; rows?: PrintRow[]; heading?: (row: PrintRow) => string;
}) {
  if (!rows) return null;
  return <section>
    <h2>{title} ({rows.length})</h2>
    {!rows.length && <p>لا توجد سجلات محفوظة في هذا القسم.</p>}
    {rows.map((row, i) => <article key={i}>
      {heading && <h3>{heading(row)}</h3>}
      <Fields row={row} />
    </article>)}
  </section>;
}

function Preview({ packet, endpoint, close }: { packet: PrintPacket; endpoint: string; close: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState<Set<string>>(() => new Set());
  const [failed, setFailed] = useState(false);
  const images = packet.assets?.filter(asset => asset.mediaType !== 'video/mp4') ?? [];
  const ready = !failed && loaded.size === images.length;
  useEffect(() => {
    const root = panel.current!;
    const previous = document.activeElement;
    const siblings = Array.from(document.body.children).filter(
      (element): element is HTMLElement => element instanceof HTMLElement && element !== root && !element.inert,
    );
    siblings.forEach(element => { element.inert = true; });
    root.focus();
    return () => {
      siblings.forEach(element => { element.inert = false; });
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label="معاينة ملف البلاغ" dir="rtl" ref={panel}
      tabIndex={-1} className={styles.preview} data-ready={ready}
      onKeyDown={event => { if (event.key === 'Escape') close(); }}>
      <div className={styles.toolbar}>
        <Button type="button" onClick={() => window.print()} disabled={!ready}>
          <Printer className="size-4" /> طباعة أو حفظ PDF
        </Button>
        <Button type="button" variant="outline" onClick={close}><X className="size-4" /> إغلاق المعاينة</Button>
      </div>
      {!ready && <p role="alert" className={styles.warning}>{failed
        ? 'تعذّر تحميل صورة محفوظة. أغلق المعاينة وأعد المحاولة قبل الطباعة.'
        : 'جارٍ تحميل صور الأدلة والتحقق منها…'}</p>}
      <div className={styles.paper}>
        <header>
          <strong>سوق حمد · سرّي · للاستخدام الرسمي</strong>
          <h1>ملف {packet.kind}</h1>
          <p>رقم القضية <bdi dir="ltr">{packet.caseId}</bdi></p>
          <p>أُعدّ في {fieldValue('preparedAt', packet.preparedAt)} · التواريخ بتوقيت الرياض</p>
        </header>
        <Fields row={{ authority: packet.request.authority, reference: packet.request.reference, purpose: packet.request.purpose }} />
        <p>نطاق النسخة · بيانات البلاغ{packet.request.sections.map(key => '، ' + printSections[key])}</p>
        {!packet.participants && <p>حُجبت حقول التواصل ومعرّفات الأطراف في هذه النسخة. قد ترد بيانات شخصية في النصوص والصور.</p>}
        <h2>حالة القضية عند إعداد النسخة</h2>
        <Fields row={packet.caseInfo} />
        <h2>البلاغ ونتيجة المراجعة الحالية</h2>
        <Fields row={packet.report} />
        <h2>البلاغ عند حفظ الأدلة</h2>
        {packet.legacy && <p className={styles.warning}>قضية قديمة أُعيد تكوينها من البيانات المتاحة وقت الترحيل. لا تثبت هذه النسخة الحالة وقت البلاغ الأصلي.</p>}
        <p>وقت الحفظ · {fieldValue('capturedAt', packet.capturedAt)}</p>
        <Fields row={packet.original} />
        <Records title="الأطراف عند الحفظ" rows={packet.participants} heading={person =>
          person.id === packet.original.reporterId ? 'المبلّغ' : 'المبلّغ عنه'} />
        {packet.participants?.some(row => !Object.hasOwn(row, 'phoneVerified')) &&
          <p>لم تُسجّل حقول التوثيق الإضافية في هذه النسخة القديمة.</p>}
        <Records title="الإعلان عند الحفظ" rows={packet.listing === undefined ? undefined : packet.listing ? [packet.listing] : []} />
        <Records title="المحادثات" rows={packet.conversations} />
        <Records title="الرسائل عند الحفظ" rows={packet.messages} />
        <Records title="الرسوم المرتبطة" rows={packet.commissions} />
        <Records title="بيانات الصور عند الحفظ" rows={packet.images} />
        {packet.assets && <section>
          <h2>ملفات الأدلة المحفوظة ({packet.assets.length})</h2>
          {packet.assets.map((asset, index) => <article key={asset.id}>
            {asset.mediaType === 'video/mp4' ? <h3>مقطع فيديو · تُطبع بياناته وبصمته فقط</h3> :
              <Image unoptimized loading="eager" width={800} height={520}
                src={endpoint + '?asset=' + encodeURIComponent(asset.id)} alt={'صورة الدليل ' + (index + 1)}
                onLoad={() => setLoaded(current => new Set(current).add(asset.id))}
                onError={() => setFailed(true)} />}
            <Fields row={asset} />
          </article>)}
        </section>}
        <Records title="قرارات الإدارة المسجّلة على البلاغ" rows={packet.decisions} />
        {packet.events && <p>يتضمن سجل القضية تفاصيل التغييرات في الأقسام المحددة فقط. قد تشمل بياناتها رسائل أضيفت بعد حفظ البلاغ.</p>}
        <Records title="سجل القضية حتى إعداد النسخة" rows={packet.events} heading={event => evidenceEventLabel(String(event.action))} />
        <footer>بصمة النسخة الأصلية المحفوظة في قاعدة البيانات (SHA-256)
          <div dir="ltr">{packet.snapshotHash}</div>
          <p>هذه البصمة تخص الأصل المحفوظ قبل اختيار الأقسام وحجب البيانات التشغيلية. النسخة المطبوعة لا تتضمن الملفات الأصلية القابلة للتشغيل.</p>
        </footer>
      </div>
    </div>, document.body,
  );
}

export function EvidencePrint({ endpoint }: { endpoint: string }) {
  const [packet, setPacket] = useState<PrintPacket | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sections, setSections] = useState<PrintSection[]>([]);
  const [reference, setReference] = useState('');
  const [authority, setAuthority] = useState('');
  const [purpose, setPurpose] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const valid = confirmed && [reference, authority, purpose].every(value => value.trim().length >= 2);
  async function prepare() {
    if (!valid || busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(endpoint, {
        method: 'PATCH', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'evidence_print', reference, authority, purpose, sections }),
      });
      const result = await response.json();
      if (!response.ok) {
        setError(result.error === 'evidence_media_incomplete'
          ? 'لم يكتمل حفظ الوسائط. أعد محاولة حفظها قبل طباعة الملف الكامل.'
          : result.error === 'evidence_integrity_failed' ? 'تعذّر التحقق من سلامة الأصل المحفوظ.'
          : 'تعذّر إعداد النسخة. راجع بيانات الطلب والصلاحيات وحالة القضية.');
        return;
      }
      setPacket(result);
    } catch {
      setError('تعذّر تحميل الملف. أعد المحاولة.');
    } finally { setBusy(false); }
  }
  return <details className="admin-disclosure">
    <summary><Printer className="inline size-4" /> طباعة ملف البلاغ لجهة مختصة</summary>
    <fieldset disabled={busy} className="admin-disclosure-body grid min-w-0 gap-3">
      <p>تتضمن النسخة بيانات البلاغ ونصه وحالته. حدّد فقط ما طلبته الجهة رسميًا. يُسجّل إعداد النسخة ولا تُرسل تلقائيًا.</p>
      <p>لإدراج الرسائل اللاحقة اختر المحادثات وسجل القضية معًا. راجع النصوص الحرة والصور قبل التسليم فقد ترد فيها بيانات شخصية.</p>
      {([['الجهة الطالبة', authority, setAuthority], ['مرجع الطلب الرسمي', reference, setReference],
        ['غرض الطلب', purpose, setPurpose]] as const).map(([label, value, set]) =>
        <label key={label} className="grid gap-1">{label}
          <input className="h-10 min-w-0 rounded border bg-background p-2" required maxLength={120}
            value={value} onChange={event => { set(event.target.value); setConfirmed(false); }} />
        </label>)}
      <label className="flex items-center gap-2 font-semibold">
        <input type="checkbox" checked={sections.length === sectionKeys.length}
          onChange={event => { setSections(event.target.checked ? sectionKeys : []); setConfirmed(false); }} />
        تحديد جميع الأدلة والبيانات
      </label>
      {sectionKeys.map(key => <label className="flex items-center gap-2" key={key}>
        <input type="checkbox" checked={sections.includes(key)}
          onChange={event => { setSections(event.target.checked ? [...sections, key] : sections.filter(k => k !== key)); setConfirmed(false); }} />
        {printSections[key]}
      </label>)}
      <label className="flex items-center gap-2 border-t pt-3">
        <input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
        تحقّقت من الجهة والطلب الرسمي ونطاق البيانات المطلوبة
      </label>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <Button type="button" className="justify-self-start" disabled={!valid || busy} onClick={() => void prepare()}>
        {busy ? 'جارٍ إعداد الملف…' : 'معاينة قبل الطباعة'}
      </Button>
    </fieldset>
    {packet && <Preview packet={packet} endpoint={endpoint} close={() => { setPacket(null); setConfirmed(false); }} />}
  </details>;
}
