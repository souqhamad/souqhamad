'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MessageCircle, Phone, X } from 'lucide-react';
import { useRouter } from 'next/navigation';

import { Button } from '@ui/button';
import { FloatingActionNotice } from '@/components/floating-action-notice';
import { useOverlayViewport } from '@/hooks/use-overlay-viewport';

function createClientIdempotencyKey(scope: string) {
  return `${scope}:${crypto.randomUUID()}`;
}

export function ListingContactActions({
  listingId,
}: {
  listingId: string;
}) {
  const router = useRouter();
  const requestKeyRef = useRef<string | null>(null);
  const [message, setMessage] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isContactSheetOpen, setIsContactSheetOpen] = useState(false);
  const viewportRef = useOverlayViewport<HTMLDivElement>();
  const [sellerPhoneNumber, setSellerPhoneNumber] = useState<string | null>();
  const cleanSellerPhoneNumber = sellerPhoneNumber?.trim() ?? '';
  const [needsVerification, setNeedsVerification] = useState(false);
  const [attempt, setAttempt] = useState('');
  const [digits, setDigits] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  function close() {
    request.current?.abort();
    request.current = null;
    setIsLoading(false);
    setSellerPhoneNumber(undefined);
    setDigits('');
    setAttempt('');
    setNeedsVerification(false);
    setIsContactSheetOpen(false);
  }

  async function contactStep(step: 'options' | 'phone' | 'verify') {
    if (request.current || isLoading) return;
    const controller = new AbortController();
    request.current = controller;
    setIsLoading(true);
    setMessage('');
    try {
      const response = await fetch(step === 'phone'
        ? '/api/marketplace/listings/' + encodeURIComponent(listingId) + '/contact' : '/api/account/phone', {
        signal: controller.signal, cache: 'no-store',
        ...(step === 'verify' ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(attempt ? { action: 'verify', attemptId: attempt, otp: digits } :
            { action: 'send', phone: digits }) } : {}),
      });
      if (controller.signal.aborted) return;
      if (response.status === 401) { router.push('/api/auth/google/start'); return; }
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) {
        setMessage(data.message || 'تعذّر إتمام الطلب الآن.');
        return;
      }
      if (step === 'options') {
        setNeedsVerification(data.enabled !== false && data.verified !== true);
        setIsContactSheetOpen(true);
      } else if (step === 'phone') {
        setSellerPhoneNumber(/^\+9665\d{8}$/.test(data.phoneNumber) ? data.phoneNumber : null);
      } else {
        setDigits('');
        if (data.verified === true) {
          close();
          setMessage('تم توثيق رقم جوالك بنجاح');
        } else if (data.attemptId) setAttempt(data.attemptId);
      }
    } catch {
      if (!controller.signal.aborted) setMessage('تعذّر إتمام الطلب الآن.');
    } finally {
      if (request.current === controller) {
        request.current = null;
        setIsLoading(false);
      }
    }
  }

  const openConversation = async () => {
    if (isLoading || requestKeyRef.current) {
      return;
    }

    requestKeyRef.current = createClientIdempotencyKey('conversation');
    setIsLoading(true);
    setMessage('');

    try {
      const response = await fetch('/api/marketplace/conversations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': requestKeyRef.current,
        },
        body: JSON.stringify({ listingId }),
      });

      if (response.status === 401) {
        router.push('/api/auth/google/start');
        return;
      }

      if (response.status === 409) {
        setMessage('لا يمكن فتح محادثة مع إعلانك أنت.');
        return;
      }

      if (!response.ok) {
        setMessage('تعذر فتح المحادثة لهذا الإعلان.');
        return;
      }

      const payload = (await response.json()) as {
        conversation?: { id?: string };
      };

      if (payload.conversation?.id) {
        setIsContactSheetOpen(false);
        router.push(
          `/conversations/${payload.conversation.id}?listingId=${encodeURIComponent(listingId)}`,
        );
        return;
      }

      setMessage('تم فتح محادثة داخلية بخصوص الإعلان.');
    } catch {
      setMessage('تعذر فتح المحادثة الآن. حاول مرة أخرى.');
    } finally {
      requestKeyRef.current = null;
      setIsLoading(false);
    }
  };

  return (
    <div className="grid gap-3">
      <Button
        className="h-11 rounded-md bg-blue-600 hover:bg-blue-700"
        disabled={isLoading}
        onClick={() => void contactStep('options')}
        type="button"
      >
        <MessageCircle className="size-4" />
        تواصل مع المعلن
      </Button>

      {isContactSheetOpen && createPortal(
        <div
          className="viewport-overlay fixed inset-0 z-[80] grid place-items-center px-4"
          ref={viewportRef}
          onClick={close}
        >
          <div
            className="w-full max-w-sm rounded-2xl border bg-white p-4 text-[#142033] shadow-2xl dark:bg-card dark:text-foreground"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mb-4 flex items-center justify-between gap-3">
              <button
                aria-label="إغلاق"
                className="grid size-9 place-items-center rounded-full text-muted-foreground transition hover:bg-slate-100 dark:hover:bg-white/10"
                onClick={close}
                type="button"
              >
                <X className="size-5" />
              </button>
              <h2 className="text-lg font-black">التواصل مع المعلن</h2>
            </div>

            {needsVerification ? <form className="grid gap-3" onSubmit={event => {
              event.preventDefault();
              void contactStep('verify');
            }}>
              <p>{attempt ? 'أدخل رمز التحقق من الرسالة النصية.' : 'للتواصل مع المعلن، يرجى توثيق رقم جوالك أولاً'}</p>
              <label dir="ltr" className="flex items-center gap-2">{!attempt && '+966'}
                <input value={digits} required inputMode="numeric" autoComplete={attempt ? 'one-time-code' : 'off'}
                  className="min-w-0 flex-1 rounded border bg-background p-2"
                  pattern={attempt ? '[0-9]{4}' : '5[0-9]{8}'}
                  aria-label={attempt ? 'رمز التحقق' : 'رقم الجوال'}
                  onChange={event => {
                    const value = event.target.value.replace(/[٠-٩۰-۹]/g, char => String(char.charCodeAt(0) & 15));
                    if ((attempt ? /^\d{0,4}$/ : /^(?:5\d{0,8})?$/).test(value)) setDigits(value);
                  }} />
              </label>
              <Button disabled={isLoading} type="submit">{attempt ? 'تحقق' : 'إرسال رمز التحقق'}</Button>
            </form> : <>
            <div className="grid divide-y rounded-xl border bg-white dark:divide-white/10 dark:bg-background">
              <button
                className="flex h-14 items-center justify-between gap-3 px-4 text-right text-sm font-bold text-blue-700 transition hover:bg-blue-50 dark:text-blue-200 dark:hover:bg-blue-400/10"
                disabled={isLoading}
                onClick={openConversation}
                type="button"
              >
                <span>
                  {isLoading
                    ? 'جار فتح المحادثة...'
                    : 'مراسلة داخل سوق حمد'}
                </span>
                <MessageCircle className="size-5 shrink-0" />
              </button>

              {sellerPhoneNumber === undefined && <button type="button" className="h-14 text-sm font-bold"
                disabled={isLoading} onClick={() => void contactStep('phone')}>إظهار رقم المعلن</button>}
              {cleanSellerPhoneNumber && (
                <a
                  className="flex h-14 items-center justify-between gap-3 px-4 text-right text-sm font-bold text-blue-700 transition hover:bg-blue-50 dark:text-blue-200 dark:hover:bg-blue-400/10"
                  dir="ltr"
                  href={`tel:${cleanSellerPhoneNumber}`}
                >
                  <span>{cleanSellerPhoneNumber}</span>
                  <Phone className="size-5 shrink-0" />
                </a>
              )}
            </div>

            {sellerPhoneNumber === null && (
              <p className="mt-3 text-center text-xs leading-6 text-muted-foreground">
                المعلن لم يضف رقم جوال في حسابه، يمكنك المراسلة داخل سوق حمد.
              </p>
            )}
            </>}
          </div>
        </div>,
        document.body,
      )}

      <FloatingActionNotice message={message} open={Boolean(message)}
        onDismiss={() => setMessage('')}
        tone={message.startsWith('تم') ? 'success' : 'danger'} />
    </div>
  );
}
