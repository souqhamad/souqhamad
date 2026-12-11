'use client';

import { useRef, useState, type FormEvent } from 'react';
import { Trash2 } from 'lucide-react';
import { ResilientImage } from '@/components/resilient-image';
import { Button } from '@ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@ui/dialog';

export type PublishedVideoPreview = { id: string; posterUrl: string };
type MediaTarget = { imageIds: string[]; videoId?: string };
type Selection = MediaTarget & { requestId: string };

function listingMediaPath(listingId: string) {
  return `/api/admin/moderation/listings/${encodeURIComponent(listingId)}/media`;
}

export function AdminListingVideo({ listingId, video }: { listingId: string; video: PublishedVideoPreview }) {
  return <section className="grid gap-2" aria-label="الفيديو المنشور">
    <h2 className="text-sm font-bold">فيديو الإعلان</h2>
    <video src={`${listingMediaPath(listingId)}?video=${encodeURIComponent(video.id)}`} poster={video.posterUrl} controls preload="none" playsInline
      aria-label="تشغيل فيديو الإعلان" className="max-h-80 w-full rounded-lg bg-black" />
  </section>;
}

export function AdminListingMediaControls({ listingId, images, video, disabled, onRemoved }: {
  listingId: string;
  images: { id: string; thumbnailUrl: string; position: number }[];
  video: PublishedVideoPreview | null;
  disabled: boolean;
  onRemoved: (target: MediaTarget) => void;
}) {
  const inFlight = useRef(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const controls = useRef<HTMLDivElement>(null);
  const [checked, setChecked] = useState<string[]>([]);
  const [removed, setRemoved] = useState<string[]>([]);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const activeImages = images.filter(image => !removed.includes(image.id));
  const activeVideo = video && !removed.includes(video.id) ? video : null;
  const selectedImages = checked.filter(id => activeImages.some(image => image.id === id));

  function confirm(target: MediaTarget, button: HTMLButtonElement) {
    opener.current = button;
    setSelection({ ...target, requestId: crypto.randomUUID() });
    setReason('');
    setError('');
    setMessage('');
  }

  async function remove(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || disabled || !selection || reason.trim().length < 3) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(listingMediaPath(listingId), {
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
      setSelection(null);
      onRemoved({ imageIds: selection.imageIds, videoId: selection.videoId });
    } catch {
      setError('تعذّر تأكيد النتيجة. حاول مجددًا.');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <>
    <div ref={controls} tabIndex={-1} className="grid gap-3 outline-none">
      {activeVideo && <div className="grid gap-2">
        <AdminListingVideo listingId={listingId} video={activeVideo} />
        <Button className="w-fit text-destructive" variant="outline" size="sm" type="button" disabled={disabled || busy}
          onClick={event => confirm({ imageIds: [], videoId: activeVideo.id }, event.currentTarget)}><Trash2 className="size-4" />حذف الفيديو</Button>
      </div>}
      {activeImages.length > 0 && <fieldset className="grid gap-2" disabled={disabled || busy}>
        <legend className="mb-2 text-sm font-bold">تحديد الصور للحذف</legend>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {activeImages.map(image => <label key={image.id} className="grid cursor-pointer gap-1 rounded-md border p-2 text-xs has-checked:border-primary">
            <ResilientImage alt="" src={image.thumbnailUrl} className="aspect-video w-full rounded-sm object-contain" />
            <span className="flex items-center gap-2">
              <input type="checkbox" className="size-4 accent-primary" checked={checked.includes(image.id)} onChange={event => {
                const enabled = event.target.checked;
                setChecked(previous => enabled ? [...previous, image.id] : previous.filter(id => id !== image.id));
              }} />
              صورة {image.position}
            </span>
          </label>)}
        </div>
        <Button className="w-fit text-destructive" variant="outline" size="sm" type="button" disabled={!selectedImages.length || disabled || busy}
          onClick={event => confirm({ imageIds: selectedImages }, event.currentTarget)}><Trash2 className="size-4" />حذف الصور المحددة</Button>
      </fieldset>}
    </div>
    {message && <p role="status" className="text-sm">{message}</p>}
    <Dialog open={Boolean(selection)} onOpenChange={open => { if (!open && !inFlight.current) setSelection(null); }}>
      <DialogContent dir="rtl" className="max-w-[26rem]" showCloseButton={false} onCloseAutoFocus={event => {
        event.preventDefault();
        (opener.current?.isConnected && !opener.current.disabled ? opener.current : controls.current)?.focus();
      }}>
        <DialogTitle>{selection?.videoId ? 'حذف فيديو الإعلان' : `حذف الصور المحددة (${selection?.imageIds.length ?? 0})`}</DialogTitle>
        <DialogDescription>يُزال الوسيط المحدد من العرض وتبقى حالة الإعلان كما هي.</DialogDescription>
        <form className="grid gap-3" onSubmit={remove}>
          <label className="grid gap-1 text-sm">سبب الحذف
            <textarea required minLength={3} maxLength={300} value={reason} disabled={busy}
              onChange={event => setReason(event.target.value)} className="rounded-lg border p-2" />
          </label>
          {error && <p role="alert" className="text-sm">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="destructive" loading={busy} loadingText="جارٍ الحذف…" disabled={disabled || reason.trim().length < 3}>تأكيد الحذف</Button>
            <Button type="button" variant="outline" disabled={busy} onClick={() => setSelection(null)}>رجوع</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  </>;
}
