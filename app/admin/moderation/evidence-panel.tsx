'use client';

import { retentionDays } from '@/lib/platform/policies';
import { useEffect, useState } from 'react';
import Image from 'next/image';
import { Clock, LockKeyhole, RefreshCw, Trash2 } from 'lucide-react';
import { Button } from '@ui/button';
import { useAdminAccess } from '@/app/admin/use-admin-access';
import type { PrintSection, PrintRow as Row } from '@/lib/admin/evidence-print';
import { EvidencePrint } from './evidence-print';
import { Ad, History, Messages, People, Submission, caseDate } from './case-content';

type EvidenceView = {
  evidenceCase: {
    status: string; captureStatus: string; retainUntil?: string; legalHold: boolean;
    snapshot: { report?: Row; capturedAt?: string; listingId?: string; listing?: Row; participants?: Row[]; messages?: Row[] };
  };
  disposalBlocked?: string | null;
  assets: Array<{ id: string; mediaType?: string | null; status: string }>;
  events: Row[]; decisions?: Row[]; page: number; hasMore: boolean;
};
type Thread = { id: string; listingId: string; createdAt: string; messages?: Row[] };

function Related({ endpoint,selected,onSelect,canManage }: {
  endpoint: string; selected: string[]; onSelect: (ids:string[])=>void; canManage: boolean;
}) {
  const [threads,setThreads] = useState<Thread[]>();
  const [next,setNext] = useState(1);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  async function request(id?:string) {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(endpoint,{ method:'PATCH',cache:'no-store',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:'evidence_related',...(id?{ids:[id]}:{page:next})}) });
      if (!response.ok) throw new Error();
      const data = await response.json() as {threads:Thread[];hasMore:boolean};
      if (id) setThreads(current=>current?.map(t=>t.id===id?data.threads[0]:t));
      else {
        setThreads(current=>[...(current??[]),...data.threads]);
        setNext(data.hasMore?next+1:0);
      }
    } catch { setError('تعذّر استرجاع المحادثات المتاحة بين الطرفين.'); }
    finally { setBusy(false); }
  }
  return <section className="grid min-w-0 gap-3">
    {!threads && <Button disabled={busy} variant="outline" onClick={()=>void request()}>محادثات أخرى بين الطرفين</Button>}
    {threads && <h2 className="font-bold">محادثات أخرى بين الطرفين</h2>}
    {threads && <p className="text-xs text-muted-foreground">تُعرض الرسائل المتاحة حتى التقييد الإداري، أو حتى وقت البلاغ عند عدم التقييد. يُسجّل الاطلاع دون تغيير الأصل.</p>}
    {threads?.length===0 && <p>لا توجد محادثات أخرى ضمن هذا النطاق.</p>}
    {threads?.map(t=><article key={t.id} className="grid min-w-0 gap-3 rounded-lg border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>إعلان <bdi>{t.listingId}</bdi> · {caseDate(t.createdAt)}</span>
        {!t.messages && <Button disabled={busy} variant="outline" onClick={()=>void request(t.id)}>عرض الرسائل</Button>}
      </div>
      {!!t.messages?.length && <>
        <div className="max-h-80 overflow-auto"><Messages rows={t.messages}/></div>
        {canManage && <label className="flex gap-2"><input type="checkbox" checked={selected.includes(t.id)}
          disabled={selected.length>=20 && !selected.includes(t.id)}
          onChange={e=>onSelect(e.target.checked?[...selected,t.id]:selected.filter(i=>i!==t.id))}/>
          إرفاق هذه المحادثة بالخطاب فقط</label>}
      </>}
    </article>)}
    {threads && next>0 && <Button disabled={busy} onClick={()=>void request()}>المزيد</Button>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </section>;
}

export function EvidencePanel({ reportId,sourceType,canManage,onChange,chat,status,statements }: {
  status:string; statements?:Array<{ id:string; sameVersion:boolean; details?:string; reason:string; createdAt:string; status:string }>;
  reportId: string; sourceType: 'Report'|'UserReport'; canManage:boolean; onChange?:()=>void; chat:boolean;
}) {
  const { isAdminAccessAllowed: canDispose } = useAdminAccess('owner');
  const endpoint = `/api/admin/moderation/${sourceType === 'Report' ? 'reports' : 'user-reports'}/${encodeURIComponent(reportId)}`;
  const [data,setData] = useState<EvidenceView|null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [reason,setReason] = useState('');
  const [confirmation,setConfirmation] = useState('');
  const [selected,setSelected] = useState<string[]>([]);
  const [limit,setLimit] = useState(15);
  const [tab,setTab] = useState('summary');
  async function load(page=1) {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(endpoint+'?page='+page,{cache:'no-store'});
      if (!response.ok) throw new Error();
      const result = await response.json() as EvidenceView;
      setData(prev=>page===1 || !prev ? result : { ...result, decisions: prev.decisions,
        events:[...prev.events,...result.events], evidenceCase:{...result.evidenceCase,snapshot:{
          ...result.evidenceCase.snapshot, messages:[...(prev.evidenceCase.snapshot.messages??[]),...(result.evidenceCase.snapshot.messages??[])],
        }} });
    } catch { setError('تعذّر عرض الأدلة المحفوظة. تحقّق من صلاحيتك وأعد المحاولة.'); }
    finally { setBusy(false); }
  }
  useEffect(()=>{
    let active = true;
    queueMicrotask(()=>{ if (active) void load(); });
    return ()=>{ active=false; };
    // The parent keys this component by report and access role.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[endpoint]);
  async function act(action: string) {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(endpoint, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, reason, days: action === 'evidence_extend' ? retentionDays : undefined, confirmation }),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(
          result.error === 'evidence_retention_protected'
            ? result.message ?? 'الإتلاف محمي: راجع حالة القضية ومدة الاحتفاظ والنزاعات والمستحقات واكتمال الحفظ.'
            : result.error === 'evidence_disposal_incomplete'
              ? 'تعذّر إكمال إتلاف الملفات. يمكن إعادة المحاولة دون فقد سجل القضية.'
              : 'لم ينفّذ الإجراء. تحقق من الصلاحية والسبب والتأكيد.',
        );
      }
      await load();
      setTab('summary');
      setSelected([]);
      onChange?.();
      setReason('');
      setConfirmation('');
    } catch (error) {
      setError(error instanceof Error ? error.message : 'تعذّر الاتصال.');
    } finally {
      setBusy(false);
    }
  }
  const current = data?.evidenceCase;
  const snapshot = current?.snapshot;
  const available: PrintSection[] = [];
  if (snapshot?.participants?.length) available.push('participants');
  if (snapshot?.listing) available.push('listing');
  if (chat && (snapshot?.messages?.length || selected.length)) available.push('messages');
  if (data?.assets.length) available.push('media');
  if (data?.events.length || data?.decisions?.length) available.push('history');
  const others = statements?.filter(row=>row.id!==reportId && row.sameVersion);
  const tabs = [
    ['summary','ملخص البلاغ'],
    ...(others?.length ? [['statements','بلاغات النسخة ('+(others.length+1).toLocaleString('ar-SA')+')']] : []),
    ...(snapshot?.listing ? [['listing','الإعلان']] : []),
    ...(chat ? [['chat','المحادثة']] : []),
    ...(data?.assets.length ? [['media','المرفقات']] : []),
    ...(available.includes('history') ? [['history','سجل الإجراءات']] : []),
    ...(canManage ? [['print','الخطاب والتنزيل'],['retention','الاحتفاظ والإتلاف']] : []),
  ];
  const retry = <Button variant="outline" disabled={busy} onClick={()=>void load()}><RefreshCw className="size-4"/>تحديث الملف</Button>;
  if (!data || !current || !snapshot) return <div role="status">{error || 'جارٍ فتح ملف الأدلة…'}{error && retry}</div>;
  if (current.status==='disposed') return <p>أُتلفت الأدلة بقرار المالك.</p>;
  const disposing = current.status==='disposing';
  const loadMore = data.hasMore && <Button variant="outline" disabled={busy} onClick={()=>void load(data.page+1)}>عرض المزيد</Button>;
  return <div className="admin-evidence grid min-w-0 gap-4 text-sm leading-7">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span role="status">{disposing ? 'الإتلاف غير مكتمل' : current.captureStatus==='complete' ? 'اكتمل الحفظ' : 'حفظ الأدلة غير مكتمل'}
        {snapshot.capturedAt && ' · '+caseDate(snapshot.capturedAt)}
        {current.retainUntil && ' · محفوظ حتى '+caseDate(current.retainUntil)}
        {current.legalHold && ' · الإتلاف معلّق'}</span>
      {retry}
    </div>
    {data.events.some(e=>e.legacy===true) && <p className="admin-notice">حُفظت البيانات المتاحة عند ترحيل السجل القديم.</p>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    {!disposing && <nav aria-label="أقسام ملف الأدلة" className="flex flex-wrap gap-2">
      {tabs.map(([key,name])=><Button key={key} variant={tab===key?'default':'outline'} aria-pressed={tab===key}
        onClick={()=>setTab(key)}>{name}</Button>)}
    </nav>}
    <div className="min-w-0 rounded-lg border bg-card p-4">
      {!disposing && <>
        {tab==='summary' && <div className="grid gap-4">
          {(snapshot.listingId || snapshot.listing?.id) ? <p>رقم الإعلان <bdi>{String(snapshot.listingId ?? snapshot.listing?.id)}</bdi></p> : null}
          {snapshot.report && <Submission row={{...snapshot.report,status}}/>}
          {!!snapshot.participants?.length && <People rows={snapshot.participants}/>}
        </div>}
        {tab==='statements' && !!others?.length && <section className="grid gap-4">
          <h2 className="font-bold">بلاغات أخرى عن النسخة نفسها</h2>
          {others.slice(0,limit).map(row=><Submission key={row.id} row={row}/>)}
          {others.length>limit && <Button variant="outline" onClick={()=>setLimit(limit+20)}>المزيد</Button>}
        </section>}
        {tab==='listing' && snapshot.listing && <Ad row={snapshot.listing}/>}
        {chat && <div hidden={tab!=='chat'}>
          {!!snapshot.messages?.length && <><h2 className="font-bold">الرسائل المحفوظة وقت البلاغ</h2>
            <div className="max-h-[55vh] overflow-auto"><Messages rows={snapshot.messages}/></div>{loadMore}</>}
          <div className="mt-4"><Related endpoint={endpoint} selected={selected} onSelect={setSelected} canManage={canManage}/></div>
        </div>}
        {tab==='history' && <div className="grid gap-3">
          {!!data.decisions?.length && <><h2 className="font-bold">القرارات الإدارية</h2><History rows={data.decisions}/></>}
          <h2 className="font-bold">سجل الإجراءات</h2><History rows={data.events}/>{loadMore}
        </div>}
        {tab==='media' && <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          {data.assets.map((a,i)=>a.status==='stored' ? a.mediaType==='video/mp4'
            ? <video key={a.id} className="max-h-96 w-full" controls preload="metadata" src={endpoint+'?asset='+encodeURIComponent(a.id)}/>
            : <Image key={a.id} unoptimized className="h-auto max-h-96 w-full object-contain" alt={'صورة الإعلان '+(i+1)}
                src={endpoint+'?asset='+encodeURIComponent(a.id)} width={800} height={600}/>
            : <p key={a.id}>{a.status==='failed'?'تعذّر حفظ المرفق':'جارٍ حفظ المرفق'}</p>)}
          {current.captureStatus!=='complete' && <Button disabled={busy} onClick={()=>void act('evidence_retry')}>إعادة محاولة حفظ الوسائط</Button>}
        </div>}
        {canManage && tab==='print' && <EvidencePrint endpoint={endpoint} available={available} relatedIds={selected}/>}
      </>}
      {canManage && (disposing || tab==='retention') && <details open className="admin-disclosure admin-danger-zone">
                  <summary>إدارة الاحتفاظ والإتلاف</summary>
                  <div className="admin-disclosure-body grid gap-3 sm:grid-cols-2">
                    <label className="grid gap-1">
                      سبب الإجراء
                      <textarea
                        value={reason}
                        maxLength={500}
                        onChange={(event) => setReason(event.target.value)}
                        className="min-h-20 rounded border bg-background p-2"
                      />
                    </label>
                    <p className="self-center">مدة كل تمديد للاحتفاظ بالأدلة {retentionDays} يومًا.</p>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy || current.status === 'disposing' || reason.trim().length < 5}
                      onClick={() => void act('evidence_extend')}
                    >
                      <Clock className="size-4" />
                      تمديد الاحتفاظ
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy || current.status === 'disposing' || reason.trim().length < 5}
                      onClick={() =>
                        void act(
                          current.legalHold
                            ? 'evidence_release'
                            : 'evidence_hold',
                        )
                      }
                    >
                      <LockKeyhole className="size-4" />
                      {current.legalHold
                        ? 'رفع تعليق الإتلاف'
                        : 'تعليق الإتلاف'}
                    </Button>
                    {data.disposalBlocked && <p className="sm:col-span-2 text-muted-foreground">{data.disposalBlocked}</p>}
                    {canDispose && <><label className="grid gap-1">
                      تأكيد الإتلاف: إتلاف الأدلة
                      <input
                        value={confirmation}
                        onChange={(event) =>
                          setConfirmation(event.target.value)
                        }
                        className="h-10 rounded border bg-background px-2"
                      />
                    </label>
                    <Button
                      type="button"
                      variant="outline"
                      className="text-destructive"
                      disabled={
                        busy || Boolean(data.disposalBlocked) ||
                        reason.trim().length < 5 ||
                        confirmation !== 'إتلاف الأدلة'
                      }
                      onClick={() => void act('evidence_dispose')}
                    >
                      <Trash2 className="size-4" />
                      {current.status === 'disposing'
                        ? 'استكمال الإتلاف'
                        : 'إتلاف الأدلة'}
                    </Button></>}
                  </div>
                </details>}
    </div>
  </div>;
}
