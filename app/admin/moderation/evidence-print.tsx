'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Image from 'next/image';
import { Download, Printer, X } from 'lucide-react';
import { Button } from '@ui/button';
import { Ad, People, Submission, History, Messages, caseDate, reasonLabel } from './case-content';
import { printSections, type PrintPacket, type PrintSection } from '@/lib/admin/evidence-print';
import styles from './evidence-print.module.css';

function Preview({ packet, endpoint, close }: { packet: PrintPacket; endpoint: string; close: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState<Set<string>>(() => new Set());
  const [failed, setFailed] = useState(false);
  const images = packet.assets?.filter(asset => asset.mediaType !== 'video/mp4') ?? [];
  const ready = !failed && loaded.size === images.length + 7;
  function loadedImage(id: string) { setLoaded(old => new Set(old).add(id)); }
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
          <Printer className="size-4" /> طباعة الخطاب أو حفظه
        </Button>
        <Button type="button" variant="outline" onClick={close}><X className="size-4" /> إغلاق المعاينة</Button>
      </div>
      {!ready && <p role="alert" className={styles.warning}>{failed
        ? 'تعذّر تحميل صورة محفوظة. أغلق المعاينة وأعد المحاولة قبل الطباعة.'
        : 'جارٍ تحميل صور الأدلة والتحقق منها…'}</p>}
      <div className={styles.paper} lang="ar">
        <div aria-hidden="true" className={styles.watermarks}>
          {Array.from({ length: 6 },(_,index)=><Image key={index} alt="" loading="eager" unoptimized
            src="/hamad-market-wordmark.webp" width={846} height={214}
            onLoad={()=>loadedImage('mark'+index)} onError={()=>setFailed(true)} />)}
        </div>
        <div className={styles.text}>
          <header>
            <Image alt="سوق حمد" unoptimized loading="eager" width={76} height={76} src="/hamad-market-logo.webp"
              onLoad={()=>loadedImage('brand')} onError={()=>setFailed(true)} />
            <div><strong>منصة سوق حمد</strong><h1>إفادة بشأن {packet.kind}</h1></div>
            <div className={styles.date}>سرّي • للاستخدام الرسمي<br/>{caseDate(packet.preparedAt)}<br/>بتوقيت الرياض</div>
          </header>
          <p className={styles.to}>السادة في <bdi>{packet.request.authority}</bdi>،</p>
          <p>السلام عليكم ورحمة الله وبركاته،</p>
          <p>إشارةً إلى طلبكم رقم <bdi>{packet.request.reference}</bdi> بشأن <bdi>{packet.request.purpose}</bdi>،
            نرفق لكم البيانات المحفوظة لدى منصة سوق حمد في نطاق الطلب.</p>
          <h2>بيانات البلاغ</h2>
          <div className={styles.references}>
            <span>رقم البلاغ <bdi>{packet.caseId}</bdi></span>
            {packet.listingId && <span>رقم الإعلان <bdi>{packet.listingId}</bdi></span>}
            {packet.capturedAt && <span>تاريخ الحفظ {caseDate(packet.capturedAt)}</span>}
          </div>
          {packet.legacy && <p>جُمعت هذه البيانات عند ترحيل السجل القديم من المعلومات المتاحة آنذاك.</p>}
          <Submission row={packet.report}/>
          {!!packet.participants?.length && <section><h2>بيانات الحساب وقت الحفظ</h2><People rows={packet.participants}/></section>}
          {packet.listing && <section><h2>الإعلان وقت الحفظ</h2><Ad row={packet.listing}/></section>}
          {!!packet.statements?.length && <section><h2>بلاغات أخرى عن نسخة الإعلان نفسها</h2>
            {packet.statements.map((r,i)=><article key={i} className={styles.statement}>
              <strong>{(i+1).toLocaleString('ar-SA')}</strong>
              <span>{reasonLabel(r.reason)}{r.details ? <bdi>{' · '+r.details}</bdi> : null}</span>
              <time>{caseDate(r.createdAt)}</time>
            </article>)}</section>}
          {!!packet.messages?.length && <section><h2>المحادثة محل البلاغ وقت الحفظ</h2><Messages rows={packet.messages}/></section>}
          {!!packet.assets?.length && <section><h2>مرفقات الإعلان</h2>
            {images.map((a,i)=><figure key={a.id}>
              <Image unoptimized loading="eager" src={endpoint+'?asset='+encodeURIComponent(a.id)} alt={'صورة الإعلان '+(i+1)}
                width={800} height={540} onLoad={()=>loadedImage('asset'+a.id)} onError={()=>setFailed(true)} />
              <figcaption>صورة الإعلان {(i+1).toLocaleString('ar-SA')}</figcaption>
            </figure>)}
            {packet.assets.some(a=>a.mediaType==='video/mp4') && <p>حُفظ مقطع مرئي للإعلان ويمكن تسليمه ضمن ملف القضية عند الطلب.</p>}
          </section>}
          {!!packet.decisions?.length && <section><h2>القرارات الإدارية</h2><History rows={packet.decisions}/></section>}
          {!!packet.events?.length && <section><h2>سجل إجراءات القضية</h2><History rows={packet.events}/></section>}
          {packet.annexes?.map((a,i)=><section className={styles.annex} key={i}>
            <h2>ملحق {(i+1).toLocaleString('ar-SA')} • محادثة أخرى بين الطرفين</h2>
            <p>أُرفقت بطلب منفصل من السجل المتاح عند إعداد الخطاب عن الإعلان رقم <bdi>{a.listingId}</bdi>.</p>
            <Messages rows={a.messages}/>
          </section>)}
          <footer>
            <p>وتفضّلوا بقبول فائق الاحترام والتقدير.</p>
            <div><span>موضع الختم</span><strong>منصة سوق حمد</strong></div>
          </footer>
        </div>
      </div>
    </div>,document.body);
}

export function EvidencePrint({ endpoint, available, relatedIds }: {
  endpoint: string; available: PrintSection[]; relatedIds: string[];
}) {
  const [authority,setAuthority] = useState('');
  const [reference,setReference] = useState('');
  const [purpose,setPurpose] = useState('');
  const [confirmed,setConfirmed] = useState('');
  const [sections,setSections] = useState<PrintSection[]>(available);
  const [mode,setMode] = useState<'print'|'download'>('print');
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [packet,setPacket] = useState<PrintPacket|null>(null);
  const download = mode === 'download';
  const annexes = !download && sections.includes('messages') ? relatedIds : [];
  const scope = JSON.stringify([mode,authority,reference,purpose,sections,annexes]);
  const valid = confirmed === scope && [reference,authority,purpose].every(v=>v.trim().length>=2);
  async function prepare() {
    if (!valid || busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(endpoint,{ method:'PATCH',cache:'no-store',headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ action: download ? 'evidence_download' : 'evidence_print', reference,authority,purpose,
          sections: download ? available : sections, ...(annexes.length && { relatedIds: annexes }) }) });
      if (!response.ok) {
        const result = await response.json();
        setError(result.error === 'evidence_media_incomplete' ? 'لم يكتمل حفظ الوسائط. أعد محاولة الحفظ أولًا.'
          : result.error === 'evidence_integrity_failed' ? 'تعذّر التحقق من سلامة الأصل المحفوظ.'
          : 'تعذّر إعداد النسخة. راجع بيانات الطلب والملاحق والصلاحيات وحالة القضية.');
        return;
      }
      if (download) {
        if (!response.headers.get('Content-Type')?.startsWith('application/zip')) throw new Error();
        const url = URL.createObjectURL(await response.blob());
        const a = document.createElement('a');
        a.href=url;
        a.download='ملف-قضية-سوق-حمد.zip';
        a.click();
        setTimeout(()=>URL.revokeObjectURL(url),30000);
      } else setPacket(await response.json());
    } catch { setError('تعذّر تحميل النسخة أو التحقق من أحد المرفقات. أعد المحاولة.'); }
    finally { setBusy(false); setConfirmed(''); }
  }
  return <section className="grid min-w-0 gap-4" id="official">
    <div className="flex flex-wrap gap-2">
      <Button disabled={busy} aria-pressed={!download} variant={download?'outline':'default'} onClick={()=>{ setMode('print'); setConfirmed(''); setError(''); }}>
        <Printer className="size-4"/>الخطاب الرسمي</Button>
      <Button disabled={busy} aria-pressed={download} variant={download?'default':'outline'} onClick={()=>{ setMode('download'); setConfirmed(''); setError(''); }}>
        <Download className="size-4"/>تنزيل ملف القضية الكامل</Button>
    </div>
    <fieldset disabled={busy} className="grid min-w-0 gap-3 rounded-lg border bg-card p-4 text-sm">
      <p>{download ? 'نسخة مستقلة تضم بيانات القضية ومرفقاتها المحفوظة فقط. لا تشمل الخطاب أو المحادثات الإضافية.'
        : 'حدّد نطاق الطلب الرسمي. راجع النصوص والصور قبل التسليم فقد تحتوي على بيانات شخصية.'} يُسجّل إعداد النسخة ولا تُرسل تلقائيًا.</p>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        {([['الجهة الطالبة',authority,setAuthority],['مرجع الطلب الرسمي',reference,setReference],['غرض الطلب',purpose,setPurpose]] as const)
          .map(([title,input,change],i)=><label key={title} className={'grid min-w-0 gap-1 '+(i===2?'sm:col-span-2':'')}>{title}
            <input className="h-10 min-w-0 rounded border bg-background px-3" required maxLength={120} value={input}
              onChange={e=>{ change(e.target.value); setConfirmed(''); }}/></label>)}
      </div>
      {!download && <div className="grid gap-2 sm:grid-cols-2">
        {available.map(key=><label className="flex items-center gap-2" key={key}>
          <input type="checkbox" checked={sections.includes(key)}
            onChange={e=>{ setSections(e.target.checked?[...sections,key]:sections.filter(k=>k!==key)); setConfirmed(''); }}/>
          {printSections[key]}</label>)}
        {!!annexes.length && <p>ملاحق المحادثات المحددة للخطاب {annexes.length.toLocaleString('ar-SA')}</p>}
      </div>}
      <label className="flex items-center gap-2 border-t pt-3">
        <input type="checkbox" checked={confirmed===scope} onChange={e=>setConfirmed(e.target.checked?scope:'')}/>
        تحقّقت من الجهة والطلب الرسمي ونطاق البيانات المطلوبة
      </label>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <Button disabled={!valid||busy} className="justify-self-start" onClick={()=>void prepare()}>
        {busy?'جارٍ إعداد النسخة…':download?'تأكيد تنزيل ملف القضية':'معاينة قبل الطباعة'}
      </Button>
    </fieldset>
    {packet && <Preview packet={packet} endpoint={endpoint} close={()=>setPacket(null)}/>}
  </section>;
}
