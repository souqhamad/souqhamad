'use client';

import { useEffect, useState } from 'react';
import { Button } from '@ui/button';
import { ActionConfirmDialog } from '@/components/action-confirm-dialog';
import { useAdminRequest } from '@/components/admin/use-admin-request';

type Review = { id: string; listingId: string; title?: string; durationMs: number };
type Decision = { id: string; action: 'approve' | 'reject' };
const path = '/api/admin/moderation/videos';

export function ListingVideosPanel() {
  const [queue, setQueue] = useState<Review[] | null>(null);
  const [selection, setSelection] = useState<string | null>(null);
  const [source, setSource] = useState<{ id: string; url: string } | null>(null);
  const [decision, setDecision] = useState<Decision | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const { begin } = useAdminRequest(true);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(path, { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error();
        const result = await response.json() as { available: boolean; videos?: Review[] };
        if (!controller.signal.aborted) setQueue(result.available ? result.videos ?? [] : null);
      } catch {
        if (!controller.signal.aborted) {
          setQueue([]);
          setError('تعذّر تحميل قائمة الفيديوهات.');
        }
      }
    })();
    return () => controller.abort();
  }, [revision]);

  useEffect(() => {
    if (!selection) return;
    const controller = new AbortController();
    let url: string | undefined;
    void (async () => {
      try {
        const response = await fetch(`${path}?id=${encodeURIComponent(selection)}`, { signal: controller.signal });
        if (!response.ok) throw new Error();
        const file = await response.blob();
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(file);
        setSource({ id: selection, url });
      } catch {
        if (!controller.signal.aborted) setError('تعذّر تحميل معاينة المقطع.');
      }
    })();
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [selection]);

  async function save() {
    if (!decision || busy) return;
    const request = begin();
    setBusy(true);
    setError('');
    try {
      const response = await fetch(path, {
        method: 'POST', signal: request.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(decision),
      });
      if (!request.isCurrent()) return;
      if (response.ok || response.status === 404) {
        setDecision(null);
        setSelection(null);
        setSource(null);
        setRevision(previous => previous + 1);
        if (response.status === 404) setError('المقطع لم يعد بانتظار المراجعة.');
      } else {
        setError('تعذّر تنفيذ قرار المراجعة. حاول مجددًا.');
        setDecision(null);
      }
    } catch {
      if (request.isCurrent()) {
        setError('تعذّر تنفيذ قرار المراجعة. حاول مجددًا.');
        setDecision(null);
      }
    } finally {
      if (request.isCurrent()) setBusy(false);
    }
  }

  if (!queue) return null;
  return <section className="rounded-xl border bg-card p-4">
    <div className="mb-3 flex items-center justify-between gap-3">
      <h2 className="text-lg font-bold">مراجعة فيديوهات الإعلانات</h2>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => {
        setError('');
        setRevision(previous => previous + 1);
      }}>تحديث</Button>
    </div>
    {error && <p role="alert" className="mb-3 text-sm text-destructive">{error}</p>}
    {!queue.length && !error && <p className="text-sm text-muted-foreground">لا توجد فيديوهات بانتظار المراجعة.</p>}
    <ul className="space-y-3">
      {queue.map(video => <li key={video.id} className="space-y-3 rounded-lg border p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-semibold">{video.title || 'إعلان بدون عنوان'} · {Math.ceil(video.durationMs / 1000)} ثانية</p>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => {
            setError('');
            setSource(null);
            setSelection(selection === video.id ? null : video.id);
          }}>{selection === video.id ? 'إغلاق المعاينة' : 'معاينة المقطع'}</Button>
        </div>
        {selection === video.id && (source?.id === video.id
          ? <div className="space-y-3">
            <video className="max-h-80 w-full rounded-lg bg-black" src={source.url} controls playsInline aria-label="معاينة فيديو الإعلان" />
            <div className="flex gap-2">
              <Button size="sm" disabled={busy} onClick={() => setDecision({ id: video.id, action: 'approve' })}>اعتماد الفيديو</Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setDecision({ id: video.id, action: 'reject' })}>رفض الفيديو</Button>
            </div>
          </div>
          : !error && <p role="status" className="text-sm text-muted-foreground">جارٍ تحميل المعاينة…</p>)}
      </li>)}
    </ul>
    <ActionConfirmDialog
      open={Boolean(decision)} title={decision?.action === 'approve' ? 'اعتماد الفيديو' : 'رفض الفيديو'}
      description={decision?.action === 'approve'
        ? 'سيظهر الفيديو المعتمد في تفاصيل الإعلان ويحلّ محل الفيديو السابق إن وُجد.'
        : 'سيظهر لصاحب الإعلان أن المقطع مرفوض. يبقى الفيديو المعتمد سابقًا متاحًا.'}
      confirmLabel="تأكيد القرار" loading={busy}
      onCancel={() => setDecision(null)} onConfirm={() => void save()}
    />
  </section>;
}
