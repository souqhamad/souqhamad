'use client';

import { useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';

export type PublishedVideoPreview = { id: string; posterUrl: string };
type Selection = { requestId: string; imageIds: string[]; videoId?: string };

export function AdminListingMediaControls({ listingId, images, video }: {
  listingId: string;
  images: { id: string }[];
  video: PublishedVideoPreview | null;
}) {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const [checked, setChecked] = useState<string[]>([]);
  const [removed, setRemoved] = useState<string[]>([]);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const activeImages = images.filter(image => !removed.includes(image.id));
  const activeVideo = video && !removed.includes(video.id) ? video : null;
  const mediaPath = `/api/admin/moderation/listings/${encodeURIComponent(listingId)}/media`;

  function confirm(target: Omit<Selection, 'requestId'>) {
    setSelection({ ...target, requestId: crypto.randomUUID() });
    setReason('');
    setError('');
    setMessage('');
    dialog.current?.showModal();
  }

  async function remove(event: FormEvent) {
    event.preventDefault();
    if (busy || !selection || reason.trim().length < 3) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(mediaPath, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...selection, reason }),
      });
      if (!response.ok) {
        setError(response.status === 404 ? 'تغيّرت وسائط الإعلان. حدّث المعاينة قبل المحاولة.' :
          response.status === 409 ? 'تعذّر الحذف بسبب حالة الوسائط الحالية. حدّث المعاينة.' :
          'تعذّر حذف الوسائط. حاول مجددًا.');
        return;
      }
      const ids = [...selection.imageIds, ...(selection.videoId ? [selection.videoId] : [])];
      setRemoved(previous => [...previous, ...ids]);
      setChecked(previous => previous.filter(id => !ids.includes(id)));
      setMessage(selection.videoId ? 'تم حذف فيديو الإعلان.' : 'تم حذف الصور المحددة.');
      dialog.current?.close();
      router.refresh();
    } catch {
      setError('تعذّر تأكيد النتيجة. حاول مجددًا.');
    } finally {
      setBusy(false);
    }
  }

  return <>
    {activeVideo && <section className="grid gap-2" aria-label="الفيديو المنشور">
      <h2 className="text-sm font-bold">فيديو الإعلان</h2>
      <video src={`${mediaPath}?video=${encodeURIComponent(activeVideo.id)}`} poster={activeVideo.posterUrl} controls preload="none" playsInline
        aria-label="تشغيل فيديو الإعلان" className="max-h-[32rem] w-full rounded-lg bg-black" />
      <button className="w-fit rounded-lg border px-3 py-2 text-sm" type="button"
        onClick={() => confirm({ imageIds: [], videoId: activeVideo.id })}>حذف الفيديو</button>
    </section>}
    {activeImages.length > 0 && <fieldset className="flex flex-wrap items-center gap-3 border-t pt-3">
      <legend className="text-sm font-bold">تحديد الصور للحذف</legend>
      {activeImages.map((image, index) => <label key={image.id} className="inline-flex items-center gap-2 text-sm">
        <input type="checkbox" checked={checked.includes(image.id)} onChange={event => {
          const enabled = event.target.checked;
          setChecked(previous => enabled ? [...previous, image.id] : previous.filter(id => id !== image.id));
        }} />
        صورة {index + 1}
      </label>)}
      <button className="rounded-lg border px-3 py-2 text-sm disabled:opacity-50" type="button" disabled={!checked.length}
        onClick={() => confirm({ imageIds: checked })}>حذف الصور المحددة</button>
    </fieldset>}
    {message && <p role="status" className="text-sm">{message}</p>}
    <dialog ref={dialog} dir="rtl" aria-labelledby="listing-media-confirm-title" className="m-auto w-[min(90vw,26rem)] rounded-lg border bg-background p-5 text-foreground"
      onCancel={event => { if (busy) event.preventDefault(); }}>
      <form className="grid gap-3" onSubmit={remove}>
        <h2 id="listing-media-confirm-title" className="font-bold">
          {selection?.videoId ? 'حذف فيديو الإعلان' : `حذف الصور المحددة (${selection?.imageIds.length ?? 0})`}
        </h2>
        <p className="text-sm">يُزال الوسيط المحدد من العرض وتبقى حالة الإعلان كما هي.</p>
        <label className="grid gap-1 text-sm">سبب الحذف
          <textarea required minLength={3} maxLength={300} value={reason} disabled={busy}
            onChange={event => setReason(event.target.value)} className="rounded-lg border p-2" />
        </label>
        {error && <p role="alert" className="text-sm">{error}</p>}
        <div className="flex gap-2">
          <button type="submit" disabled={busy || reason.trim().length < 3} className="rounded-lg border px-3 py-2 text-sm disabled:opacity-50">
            {busy ? 'جارٍ الحذف…' : 'تأكيد الحذف'}
          </button>
          <button type="button" disabled={busy} className="rounded-lg border px-3 py-2 text-sm" onClick={() => dialog.current?.close()}>رجوع</button>
        </div>
      </form>
    </dialog>
  </>;
}
