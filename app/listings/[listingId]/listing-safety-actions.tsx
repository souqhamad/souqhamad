'use client';

import { useEffect, useRef, useState } from 'react';
import { Flag, Heart } from 'lucide-react';
import { useRouter } from 'next/navigation';

import { Button } from '@ui/button';
import { FloatingActionNotice } from '@/components/floating-action-notice';
import { useAuthSession } from '@/hooks/use-auth-session';
import { scheduleIdleTask } from '@/lib/client-idle-task';
import { cn } from '@/lib/utils';

function createClientIdempotencyKey(scope: string) {
  return `${scope}:${crypto.randomUUID()}`;
}

type FavoriteStatePayload = {
  isFavorite?: boolean;
  canFavorite?: boolean;
};

export function ListingSafetyActions({
  listingId,
  sellerId,
  isOwnListing = false,
  showFavorite = true,
  showReport = true,
}: {
  listingId: string;
  sellerId: string;
  isOwnListing?: boolean;
  showFavorite?: boolean;
  showReport?: boolean;
}) {
  const router = useRouter();
  const { isSessionLoading, session } = useAuthSession();
  const [notice, setNotice] = useState('');
  const [isFavorite, setIsFavorite] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isReporting, setIsReporting] = useState(false);
  const reportInFlightRef = useRef(false);
  const [reportedFor, setReportedFor] = useState<string | null>(null);
  const [reportStateLoadedFor, setReportStateLoadedFor] = useState<string | null>(null);
  const reportIdentity = session.authenticated && session.user
    ? JSON.stringify([session.user.id, listingId]) : null;
  const isReported = reportIdentity !== null && reportedFor === reportIdentity;
  const [canFavorite, setCanFavorite] = useState(!isOwnListing);
  const canShowFavorite = showFavorite && canFavorite && !isOwnListing;
  const canShowReport = showReport && !isOwnListing;

  useEffect(() => {
    if (isSessionLoading || !reportIdentity || !canShowReport) return;
    let cancelled = false;
    const controller = new AbortController();
    void fetch(`/api/marketplace/listings/${listingId}/reports`, {
      cache: 'no-store', signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) return;
      const payload = await response.json() as { isReported?: boolean };
      if (!cancelled) setReportedFor(payload.isReported ? reportIdentity : null);
    }).catch(() => {}).finally(() => {
      if (!cancelled) setReportStateLoadedFor(reportIdentity);
    });
    return () => { cancelled = true; controller.abort(); };
  }, [canShowReport, isSessionLoading, listingId, reportIdentity]);

  useEffect(() => {
    let isCurrent = true;

    async function checkFavoritePermission() {
      try {
        if (!session.authenticated || !session.user) {
          if (isCurrent) {
            setCanFavorite(true);
            setIsFavorite(false);
          }
          return;
        }

        if (session.user.id === sellerId) {
          if (isCurrent) {
            setCanFavorite(false);
            setIsFavorite(false);
          }
          return;
        }

        const favoriteResponse = await fetch(
          `/api/marketplace/listings/${listingId}/favorite`,
          { cache: 'no-store' },
        );

        if (!favoriteResponse.ok) {
          if (isCurrent) {
            setCanFavorite(true);
          }
          return;
        }

        const favoriteState = (await favoriteResponse.json()) as FavoriteStatePayload;

        if (isCurrent) {
          setCanFavorite(favoriteState.canFavorite !== false);
          setIsFavorite(Boolean(favoriteState.isFavorite));
        }
      } catch {
        if (isCurrent) {
          setCanFavorite(true);
        }
      }
    }

    let cancelIdleCheck = () => {};

    if (!isSessionLoading) {
      cancelIdleCheck = scheduleIdleTask(() => {
        void checkFavoritePermission();
      });
    }

    return () => {
      isCurrent = false;
      cancelIdleCheck();
    };
  }, [isSessionLoading, listingId, sellerId, session]);

  const saveFavorite = async () => {
    setIsSaving(true);
    setNotice('');
    const previousFavorite = isFavorite;

    try {
      setIsFavorite(!previousFavorite);

      const response = await fetch(
        `/api/marketplace/listings/${listingId}/favorite`,
        {
          method: 'POST',
          headers: {
            'Idempotency-Key': createClientIdempotencyKey('favorite-toggle'),
          },
        },
      );

      if (response.status === 401) {
        setIsFavorite(previousFavorite);
        router.push('/api/auth/google/start');
        return;
      }

      if (response.status === 409) {
        setIsFavorite(previousFavorite);
        setNotice('لا يمكن حفظ إعلانك أنت في المفضلة.');
        return;
      }

      if (!response.ok) {
        setIsFavorite(previousFavorite);
        setNotice('تعذر تحديث المفضلة الآن.');
        return;
      }

      const payload = (await response.json()) as { status?: string };
      setIsFavorite(payload.status !== 'removed');
      setNotice(
        payload.status === 'removed'
          ? 'تمت إزالة الإعلان من المفضلة.'
          : 'تم حفظ الإعلان في المفضلة.',
      );
        } catch {
      setIsFavorite(previousFavorite);
      setNotice('تعذر تحديث المفضلة الآن.');
    } finally {
      setIsSaving(false);
    }
  };

  const reportCurrentListing = async () => {
    if (reportInFlightRef.current || isReported) return;
    reportInFlightRef.current = true;
    setIsReporting(true);
    setNotice('');

    try {
      const response = await fetch(
        `/api/marketplace/listings/${listingId}/reports`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': createClientIdempotencyKey('listing-report'),
          },
          body: JSON.stringify({
            reason: 'prohibited_item',
            details: 'بلاغ من صفحة تفاصيل الإعلان.',
          }),
        },
      );

      if (response.status === 401) {
        router.push('/api/auth/google/start');
        return;
      }

      const payload = await response.json() as { status?: string; error?: string };
      if (response.status === 409 && payload.error === 'already_reported') {
        setReportedFor(reportIdentity);
        setNotice('لديك بلاغ مفتوح على هذا الإعلان.');
        return;
      }
      if (!response.ok || payload.status !== 'reported') {
        setNotice('تعذر إرسال البلاغ الآن.');
        return;
      }
      setReportedFor(reportIdentity);
      setNotice('تم إرسال البلاغ للمراجعة.');
    } catch {
      setNotice('تعذر إرسال البلاغ الآن.');
    } finally {
      reportInFlightRef.current = false;
      setIsReporting(false);
    }
  };

  const noticeTone =
    notice.startsWith('تعذر') || notice.startsWith('لا يمكن')
      ? 'danger'
      : 'success';

  return (
    <div className="grid gap-2">
      <FloatingActionNotice
        message={notice}
        onDismiss={() => setNotice('')}
        open={Boolean(notice)}
        tone={noticeTone}
      />
      <div
        className={cn(
          'grid gap-2',
          canShowFavorite && canShowReport
            ? 'grid-cols-2'
            : 'grid-cols-1',
        )}
      >
        {canShowFavorite && (
        <Button
          variant="outline"
          className={cn(
            'rounded-md',
            isFavorite &&
              'border-blue-500 bg-blue-50 text-blue-700 hover:bg-blue-100 dark:border-blue-300/40 dark:bg-blue-500/15 dark:text-blue-200',
          )}
          disabled={isSaving}
          onClick={saveFavorite}
          aria-pressed={isFavorite}
        >
          <Heart className={cn('size-4', isFavorite && 'fill-current')} />
          حفظ
        </Button>
        )}
        {canShowReport && (
        <Button
          variant="outline"
          className={cn('rounded-md', isReported &&
            'border-red-500/50 bg-red-50 text-red-600 dark:border-red-400/40 dark:bg-red-400/10 dark:text-red-400 disabled:opacity-100')}
          disabled={isReporting || isReported || isSessionLoading || Boolean(reportIdentity && reportStateLoadedFor !== reportIdentity)}
          onClick={reportCurrentListing}
          aria-pressed={isReported}
          title={isReported ? 'تم إرسال البلاغ للمراجعة' : undefined}
        >
          <Flag className={cn('size-4', isReported && 'fill-current')} />
          إبلاغ
        </Button>
        )}
      </div>
    </div>
  );
}
