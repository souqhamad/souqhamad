'use client';

import { contactSearchHeaders } from '@/lib/admin/contact-search';
import { adminSignInHref } from '@/lib/auth/admin-sign-in';

import { AdminPageHeading } from '@/components/admin/page-heading';
import { QuickCustomerSearch } from '@/components/admin/admin-shell';
import { AdminRecordPreview } from '@/components/admin/record-preview';
import { AdminResultsTable } from '@/components/admin/results-table';
import { TechnicalDetails } from '@/components/admin/record-details';
import { useAdminRequest } from '@/components/admin/use-admin-request';
import { commitUserEdit, createUserDraft, reconcileUserEdit, userEditIsDirty, type UserDraft, type UserEdit } from '@/components/admin/user-edits';

import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  BadgeCheck,
  ExternalLink,
  MessageCircle,
  Percent,
  Phone,
  Save,
  ShieldCheck,
  Megaphone,
  Trash2,
} from 'lucide-react';

import { ActionConfirmDialog } from '@/components/action-confirm-dialog';
import { FloatingActionNotice } from '@/components/floating-action-notice';
import { SellerAvatar } from '@/components/seller-avatar';
import { useInfiniteScroll } from '@/hooks/use-infinite-scroll';
import { accountLabels, accountState } from '@/lib/admin/account-status';
import { RecordFilters, dateFields, linkedFilters, type Filters } from '@/components/admin/record-filters';
import { Button } from '@ui/button';
import { useAdminAccess } from '../use-admin-access';

type AdminUserRecord = {
  id: string;
  email: string;
  name?: string;
  picture?: string;
  phoneNumber?: string;
  phoneManaged?: boolean;
  phoneVerifiedAt?: string;
  closedBy?: string;
  archiveUntil?: string;
  retentionActive?: boolean;
  lastActiveAt?: string;
  phoneHistory?: { id: string; maskedPhone: string; verifiedAt: string }[];
  phoneUpdatedAt?: string;
  role: 'user' | 'moderator' | 'admin' | string;
  deletedAt?: string;
  commissionAgreementVersion?: string;
  commissionAgreementAccepted?: string;
  createdAt: string;
  updatedAt: string;
  counts: {
    listings: number;
    conversations: number;
    messages: number;
    favorites: number;
    reports: number;
    userReportsReceived?: number;
    commissions: number;
    pushSubscriptions: number;
  };
};

type PaginationMeta = {
  page: number;
  limit: number;
  hasMore: boolean;
  nextPage: number | null;
  total?: number;
};

const roleLabels: Record<string, string> = {
  user: 'عميل',
  moderator: 'مشرف',
  admin: 'مدير',
  owner: 'مالك المنصة',
};

function formatNumber(value: number) {
  return new Intl.NumberFormat('ar-SA').format(value);
}

function formatDate(value?: string) {
  if (!value) {
    return 'غير متوفر';
  }

  return new Intl.DateTimeFormat('ar-SA-u-ca-gregory', {
    timeZone: 'Asia/Riyadh',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value));
}

function AccountBadge({ user }: { user: AdminUserRecord }) {
  const state = accountState(user);
  return <span data-admin-status={state === 'active' ? 'active' : state === 'disabled' ? 'paused' : 'deleted'}
    className="admin-status" title={state === 'disabled' ? 'حساب معطّل إداريًا' : undefined}>
    {accountLabels[state]}
  </span>;
}

function normalizeRole(role: string): UserDraft['role'] {
  return role === 'admin' || role === 'moderator' ? role : 'user';
}

export default function AdminUsersPage() {
  const router = useRouter();
  const quickSearch = useContext(QuickCustomerSearch);
  const {
    adminAccessNotice,
    adminUserId,
    adminAccessRole,
    isAdminAccessAllowed,
    verifyAdminAccess,
  } = useAdminAccess('admin');
  const isOwner = adminAccessRole === 'owner' || adminAccessRole === 'admin';
  const [users, setUsers] = useState<AdminUserRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [edits, setEdits] = useState<Record<string, UserEdit>>({});
  const [pagination, setPagination] = useState<PaginationMeta | null>(null);
  const [filters, setFilters] = useState<Filters>({});
  const [appliedQuery, setAppliedQuery] = useState('');
  const [isLinkedQueryReady, setIsLinkedQueryReady] = useState(false);
  const roleFilter = filters.role ?? 'all';
  const [notice, setNotice] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [savingUserId, setSavingUserId] = useState<string | null>(null);
  const [deletingUserId, setDeletingUserId] = useState<string | null>(null);
  const [userAction, setUserAction] = useState<'disable' | 'restore' | 'unlink' | 'permanent' | null>(null);
  const [reviewReason, setReviewReason] = useState('');
  const validReason = reviewReason.trim().length >= 5 && !/[\d٠-٩۰-۹]/.test(reviewReason);
  const [reveal, setReveal] = useState<{ userId: string; id: string; phone?: string; busy?: boolean; error?: string } | null>(null);
  const [pendingUserConfirm, setPendingUserConfirm] = useState<{
    user: AdminUserRecord;
    action: 'soft' | 'permanent' | 'restore' | 'unlink';
  } | null>(null);
  const { begin: beginLoad, invalidate: invalidateLoad } = useAdminRequest(isAdminAccessAllowed, JSON.stringify([appliedQuery, filters]));
  const { begin: beginMutation } = useAdminRequest(isAdminAccessAllowed);

  const totalUsers = pagination?.total ?? users.length;
  const usersWithPhone = useMemo(
    () => users.filter((user) => Boolean(user.phoneNumber)).length,
    [users],
  );
  const selectedIndex = users.findIndex(user => user.id === selectedId);
  const userIsDirty = (user: AdminUserRecord) => userEditIsDirty(edits[user.id]);

  const refreshUsers = useCallback(
    async (page = 1) => {
      const request = beginLoad();
      setIsLoading(true);
      setNotice('');

      try {
        if (!(await verifyAdminAccess())) {
          if (!request.isCurrent()) return;
          setUsers([]);
          setPagination(null);
          return;
        }
        if (!request.isCurrent()) return;

        const params = new URLSearchParams({
          page: String(page),
          limit: '20',
          ...filters,
          role: roleFilter,
        });

        if (isOwner) {
          params.set('includeDeleted', '1');
        }

        if (appliedQuery) params.set('query', appliedQuery);
        const headers = contactSearchHeaders('users', params);
        const response = await fetch(`/api/admin/users?${params}`, {
          headers,
          cache: 'no-store',
          signal: request.signal,
        });
        if (!request.isCurrent()) return;

        if (response.status === 401) {
          router.push(adminSignInHref('/admin/users'));
          return;
        }

        if (response.status === 403) {
          setNotice('هذه الصفحة مخصصة للإدارة فقط.');
          setUsers([]);
          return;
        }

        if (!response.ok) {
          if (page === 1) { setUsers([]); setPagination(null); }
          setNotice('تعذر تحميل المستخدمين.');
          return;
        }

        const payload = (await response.json()) as {
          users?: AdminUserRecord[];
          pagination?: PaginationMeta;
        };
        const nextUsers = payload.users ?? [];
        if (!request.isCurrent()) return;

        setUsers((currentUsers) =>
          page === 1 ? nextUsers : [...currentUsers, ...nextUsers.filter(user => !currentUsers.some(row => row.id === user.id))],
        );
        setEdits((current) => ({
          ...current,
          ...Object.fromEntries(nextUsers.map(user => [user.id, reconcileUserEdit(current[user.id], createUserDraft(user))])),
        }));
        setPagination(payload.pagination ?? null);
      } catch {
        if (request.isCurrent()) {
          if (page === 1) { setUsers([]); setPagination(null); }
          setNotice('تعذر الاتصال لتحميل المستخدمين. حاول مجددًا.');
        }
      } finally {
        if (request.isCurrent()) setIsLoading(false);
      }
    },
    [appliedQuery, isOwner, roleFilter, filters, router, verifyAdminAccess, beginLoad],
  );

  useEffect(() => {
    document.documentElement.lang = 'ar';
    document.documentElement.dir = 'rtl';

    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) {
        const params = new URLSearchParams(window.location.search);
        setFilters(quickSearch ? {} : linkedFilters(params, ['status', 'recent', 'userId']));
        setAppliedQuery(quickSearch?.phone ?? params.get('query')?.trim() ?? '');
        setSelectedId(null);
        setUsers([]);
        setPagination(null);
        setIsLinkedQueryReady(true);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [quickSearch]);

  useEffect(() => {
    if (!isLinkedQueryReady) {
      return;
    }

    if (!adminAccessRole) {
      let cancelled = false;
      queueMicrotask(() => {
        if (cancelled) return;
        setUsers([]); setEdits({}); setPagination(null); setSelectedId(null); setPendingUserConfirm(null);
        setSavingUserId(null); setDeletingUserId(null); setUserAction(null);
      });
      void verifyAdminAccess();
      return () => { cancelled = true; };
    }

    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) {
        void refreshUsers(1);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [adminAccessRole, isLinkedQueryReady, refreshUsers, verifyAdminAccess]);

  const usersLoadMoreRef = useInfiniteScroll({
    enabled: Boolean(pagination?.hasMore),
    isLoading,
    onLoadMore: () => {
      void refreshUsers(pagination?.nextPage ?? 1);
    },
  });

  const updateDraft = useCallback(
    (userId: string, updates: Partial<UserDraft>) => {
      setEdits((current) => {
        const edit = current[userId];
        if (!edit) return current;
        const draft = { ...edit.draft, ...updates };
        return { ...current, [userId]: { ...edit, draft,
          conflicts: edit.conflicts.filter(field => draft[field] !== edit.base[field]) } };
      });
    },
    [],
  );

  const saveUser = useCallback(
    async (userId: string, phoneOverride?: string) => {
      const edit = edits[userId];
      const draft = edit?.draft;
      const user = users.find(row => row.id === userId);

      if (!draft || !user || edit.conflicts.length) {
        return;
      }
      const phoneNumber = phoneOverride ?? draft.phoneNumber;
      const body = {
        ...(phoneOverride === undefined && isOwner && draft.role !== normalizeRole(user.role) ? { role: draft.role } : {}),
        ...(phoneNumber !== (user.phoneNumber ?? '') ? { phoneNumber } : {}),
      };
      if (!Object.keys(body).length) return;
      const request = beginMutation();
      invalidateLoad();

      setSavingUserId(userId);
      setNotice('');

      try {
        const response = await fetch(`/api/admin/users/${userId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const payload = (await response.json().catch(() => null)) as {
          user?: AdminUserRecord;
          message?: string;
          error?: string;
          deletedAt?: string;
          archiveUntil?: string;
        } | null;
        if (!request.isCurrent()) return;

        if (response.status === 401) {
          router.push(adminSignInHref('/admin/users'));
          return;
        }

        if (!response.ok || !payload?.user) {
          setNotice(
            payload?.message ??
              payload?.error ??
              'تعذر تحديث بيانات المستخدم.',
          );
          return;
        }

        const updatedUser = payload.user;

        setUsers((currentUsers) =>
          currentUsers.map((user) =>
            user.id === updatedUser.id ? { ...updatedUser, phoneHistory: user.phoneHistory } : user,
          ),
        );
        setEdits((current) => ({ ...current,
          [updatedUser.id]: commitUserEdit(current[updatedUser.id], body, createUserDraft(updatedUser)),
        }));
        if (roleFilter !== 'all' || appliedQuery) void refreshUsers(1);
        setNotice('تم تحديث بيانات المستخدم.');
      } catch {
        if (request.isCurrent()) setNotice('تعذر الاتصال لحفظ المستخدم. بقيت تعديلاتك في المسودة.');
      } finally {
        if (request.isCurrent()) setSavingUserId(null);
      }
    },
    [edits, users, isOwner, router, beginMutation, invalidateLoad, roleFilter, appliedQuery, refreshUsers],
  );

  const deleteUser = useCallback(
    async (user: AdminUserRecord, mode: 'soft' | 'permanent', reason?: string) => {
      const request = beginMutation();
      invalidateLoad();
      const isPermanent = mode === 'permanent';
      setPendingUserConfirm(null);
      setDeletingUserId(user.id);
      setUserAction(isPermanent ? 'permanent' : 'disable');
      setNotice('');

      try {
        const response = await fetch(`/api/admin/users/${user.id}?mode=${mode}`, {
          method: 'DELETE',
          ...(reason ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason }) } : {}),
        });
        const payload = (await response.json().catch(() => null)) as {
          message?: string;
          error?: string;
          deletedAt?: string;
          archiveUntil?: string;
        } | null;
        if (!request.isCurrent()) return;

        if (response.status === 401) {
          router.push(adminSignInHref('/admin/users'));
          return;
        }

        if (!response.ok) {
          setNotice(
            payload?.message ??
              payload?.error ??
              (isPermanent
                ? 'تعذر حذف المستخدم نهائيًا.'
                : 'تعذر تعطيل الحساب الآن.'),
          );
          return;
        }

        setUsers((currentUsers) =>
          mode === 'soft' && isOwner
            ? currentUsers.map((currentUser) =>
                currentUser.id === user.id
                  ? { ...currentUser, deletedAt: payload?.deletedAt, closedBy: 'admin', archiveUntil: payload?.archiveUntil, retentionActive: true }
                  : currentUser,
              )
            : currentUsers.filter((currentUser) => currentUser.id !== user.id),
        );
        setEdits((current) => {
          const next = { ...current };
          delete next[user.id];
          return next;
        });
        void refreshUsers(1);
        setNotice(
          isPermanent
            ? 'تم حذف المستخدم وبياناته نهائيًا.'
            : 'تم تعطيل حساب المستخدم مع الاحتفاظ ببياناته.',
        );
      } catch {
        if (request.isCurrent()) setNotice('تعذر الاتصال لتنفيذ إجراء الحساب. حاول مجددًا.');
      } finally {
        if (request.isCurrent()) { setDeletingUserId(null); setUserAction(null); }
      }
    },
    [isOwner, router, beginMutation, invalidateLoad, refreshUsers],
  );

  const updateAccountAccess = useCallback(
    async (user: AdminUserRecord, action: 'restore' | 'unlink', reason: string) => {
      const unlink = action === 'unlink';
      const request = beginMutation();
      invalidateLoad();
      setPendingUserConfirm(null);
      setDeletingUserId(user.id);
      setUserAction(action);
      setNotice('');

      try {
        const response = await fetch(`/api/admin/users/${user.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(unlink ? { unlinkPhone: user.phoneVerifiedAt, reason } : { accountStatus: 'active', reason }),
          signal: request.signal,
        });
        const payload = (await response.json().catch(() => null)) as {
          user?: AdminUserRecord;
          message?: string;
          error?: string;
          deletedAt?: string;
          archiveUntil?: string;
        } | null;
        if (!request.isCurrent()) return;

        if (!response.ok || !payload?.user) {
          setNotice(payload?.message ?? (unlink ? 'تعذر فك ارتباط الرقم.' : 'تعذر إعادة تفعيل الحساب.'));
          return;
        }

        setUsers((currentUsers) =>
          currentUsers.map((currentUser) =>
            currentUser.id === user.id ? { ...payload.user!, phoneHistory: currentUser.phoneHistory } : currentUser,
          ),
        );
        setEdits(current => ({ ...current, [user.id]: reconcileUserEdit(current[user.id], createUserDraft(payload.user!)) }));
        void refreshUsers(1);
        setNotice(unlink ? 'تم فك ارتباط رقم الجوال دون تغيير حالة الحساب.' : 'تمت إعادة تفعيل حساب المستخدم.');
      } catch {
        if (request.isCurrent()) setNotice('تعذر الاتصال. حدّث ملف العميل قبل المحاولة مجددًا.');
      } finally {
        if (request.isCurrent()) { setDeletingUserId(null); setUserAction(null); }
      }
    },
    [beginMutation, invalidateLoad, refreshUsers],
  );

  if (!isAdminAccessAllowed) return <main dir="rtl"><div className="admin-page"><AdminPageHeading title="إدارة المستخدمين" /><p role="status">{adminAccessNotice || 'جارٍ التحقق من الصلاحية…'}</p></div></main>;

  return (
    <main className="min-h-screen overflow-x-hidden smartstore-stable-page bg-background text-foreground" dir="rtl">
      <FloatingActionNotice
        closeLabel="إغلاق نتيجة إجراء المستخدم"
        message={notice}
        onDismiss={() => setNotice('')}
        open={Boolean(notice)}
        tone={notice.startsWith('تم') ? 'success' : 'danger'}
      />
      <ActionConfirmDialog
        confirmDisabled={!validReason}
        confirmLabel={
          pendingUserConfirm?.action === 'restore'
            ? 'إعادة التفعيل'
            : pendingUserConfirm?.action === 'unlink'
              ? 'فك الارتباط'
              : pendingUserConfirm?.action === 'permanent'
                ? 'حذف نهائي'
                : 'تعطيل الحساب'
        }
        description={
          pendingUserConfirm
            ? pendingUserConfirm.action === 'restore'
              ? `سيتم إعادة تفعيل حساب ${pendingUserConfirm.user.email}.`
              : pendingUserConfirm.action === 'unlink'
                ? `بعد التحقق من انتقال الرقم، سيُفك ارتباطه بحساب ${pendingUserConfirm.user.email}. ستبقى حالة الحساب كما هي، وسيتطلب النشر والتواصل توثيق رقم من جديد. لن ينتقل الحساب أو محتواه إلى صاحب الرقم.`
                : pendingUserConfirm.action === 'permanent'
                  ? `سيتم حذف حساب ${pendingUserConfirm.user.email} وبياناته نهائيًا ولا يمكن التراجع.`
                  : `سيتم تعطيل حساب ${pendingUserConfirm.user.email} مع الاحتفاظ ببياناته للمراجعة.`
            : ''
        }
        loading={Boolean(
          pendingUserConfirm && deletingUserId === pendingUserConfirm.user.id,
        )}
        loadingText="جاري التنفيذ..."
        onCancel={() => { setReviewReason(''); setPendingUserConfirm(null); }}
        onConfirm={() => {
          if (!pendingUserConfirm) {
            return;
          }

          const reason = reviewReason.trim();
          if (!validReason) return;
          setReviewReason('');
          if (pendingUserConfirm.action === 'restore' || pendingUserConfirm.action === 'unlink') {
            void updateAccountAccess(pendingUserConfirm.user, pendingUserConfirm.action, reason);
          } else {
            void deleteUser(pendingUserConfirm.user, pendingUserConfirm.action, reason);
          }
        }}
        open={Boolean(pendingUserConfirm)}
        title={
          pendingUserConfirm?.action === 'restore'
            ? 'تأكيد إعادة التفعيل'
            : pendingUserConfirm?.action === 'unlink'
              ? 'تأكيد فك ارتباط رقم الجوال'
              : pendingUserConfirm?.action === 'permanent'
                ? 'تأكيد الحذف النهائي'
                : 'تأكيد تعطيل الحساب'
        }
        tone={pendingUserConfirm?.action === 'restore' || pendingUserConfirm?.action === 'unlink' ? 'default' : 'danger'}
      >
        {pendingUserConfirm && <label>سبب الإجراء (خمسة أحرف على الأقل دون أرقام)
          <input className="w-full rounded-md border bg-background p-2" maxLength={200} value={reviewReason}
            onChange={event => setReviewReason(event.target.value)} />
          {reviewReason && !validReason && <span className="text-destructive" role="alert">اكتب خمسة أحرف على الأقل دون أرقام.</span>}
        </label>}
      </ActionConfirmDialog>
      <ActionConfirmDialog open={!!reveal && reveal.userId === selectedId && adminAccessRole === 'owner'}
        title="مراجعة إثبات الجوال" confirmDisabled={!reveal?.phone && !validReason} confirmLabel={reveal?.phone ? 'إغلاق' : 'عرض الرقم'}
        description="يُسجّل سبب الاطلاع ووقت الوصول في سجل الإدارة." loading={reveal?.busy}
        onCancel={() => { setReveal(null); setReviewReason(''); }}
        onConfirm={async () => {
          if (!reveal || reveal.busy) return;
          if (reveal.phone) { setReveal(null); setReviewReason(''); return; }
          const reason = reviewReason.trim();
          if (!validReason) return;
          setReveal({ ...reveal, busy: true });
          const request = beginMutation();
          const response = await fetch('/api/admin/users/' + encodeURIComponent(reveal.userId), {
            method: 'PATCH', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ revealVerification: reveal.id, reason }),
          }).catch(() => null);
          const data = await response?.json().catch(() => null);
          if (request.isCurrent()) setReveal(current => current?.id === reveal.id ? {
            ...reveal, busy: false, ...(response?.ok && data?.phone ? { phone: data.phone } : { error: 'تعذّر عرض الرقم.' }),
          } : current);
        }}>
        {reveal?.phone ? <bdi dir="ltr">{reveal.phone}</bdi> : <label>سبب الاطلاع (خمسة أحرف على الأقل دون أرقام)
          <input className="w-full rounded-md border bg-background p-2" maxLength={200} value={reviewReason}
            onChange={event => setReviewReason(event.target.value)} />{reveal?.error}</label>}
      </ActionConfirmDialog>
      <div className="admin-page smartstore-stable-content">
        <AdminPageHeading title="إدارة المستخدمين" actions={<Button variant="outline" onClick={() => void refreshUsers(1)}>تحديث</Button>} />

        {(adminAccessNotice || notice) && (
          <div className="rounded-md border bg-card px-4 py-3 text-sm text-muted-foreground shadow-sm">
            {adminAccessNotice || notice}
          </div>
        )}

        <section
          className={`admin-statistics sm:grid-cols-3${pagination ? '' : ' invisible'}`}
          aria-hidden={!pagination}
        >
          <div>
            <div className="text-xs text-muted-foreground">{pagination?.total !== undefined ? 'النتائج المطابقة' : 'المستخدمون المحمّلون'}</div>
            <div className="mt-1 min-h-7 text-xl font-bold">{pagination ? formatNumber(totalUsers) : null}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">أرقام تواصل في السجلات المحمّلة</div>
            <div className="mt-1 min-h-7 text-xl font-bold">{pagination ? formatNumber(usersWithPhone) : null}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">المعروض حاليًا</div>
            <div className="mt-1 min-h-7 text-xl font-bold">{pagination ? formatNumber(users.length) : null}</div>
          </div>
        </section>

        <RecordFilters label="تصفية العملاء" values={{ ...filters, query: appliedQuery }} instant={['role', 'status']}
          onApply={({ query: nextQuery = '', ...next }) => {
            setSelectedId(null);
            setUsers([]);
            setPagination(null);
            setAppliedQuery(nextQuery);
            setFilters(next);
          }}
          primary={[
            { name: 'query', inputName: 'userSearch', label: 'بحث', type: 'search', placeholder: 'الاسم، البريد، رقم الجوال، أو معرف المستخدم' },
            { name: 'status', label: 'حالة الحساب', options: { '': 'كل الحالات', ...accountLabels } },
            { name: 'role', inputName: 'userRoleFilter', label: 'الدور', options: { all: 'الكل', ...roleLabels } },
            { name: 'sort', label: 'الترتيب', options: { '': 'آخر تحديث', newest: 'الأحدث تسجيلًا', oldest: 'الأقدم تسجيلًا', recent: 'الأحدث نشاطًا', earliest: 'الأقدم نشاطًا' } },
          ]}
          extra={[
            { name: 'verified', label: 'توثيق الجوال', options: { '': 'الكل', yes: 'موثّق', no: 'غير موثّق' } },
            { name: 'agreement', label: 'اتفاقية رسوم المنصة', options: { '': 'الكل', yes: 'مقبولة', no: 'غير مقبولة' } },
            { name: 'listings', label: 'سجلات الإعلانات', options: { '': 'الكل', yes: 'لديه إعلانات', no: 'دون إعلانات' } },
            { name: 'due', label: 'رسوم مستحقة', options: { '': 'الكل', yes: 'نعم', no: 'لا' } },
            { name: 'dateField', label: 'نوع التاريخ', options: { '': 'التسجيل', activity: 'آخر نشاط', closed: 'الإغلاق' } },
            ...dateFields,
            { name: 'recent', label: 'النشاط الأخير', options: { '': 'الكل', '1': 'نشاط خلال 14 يومًا' } },
            { name: 'userId', label: 'معرّف الحساب أو رقم الجوال' },
          ]} dateHint="التواريخ حسب الحقل المحدد" />
        <Link className="text-sm text-primary underline" href="/admin/audit-log?action=account:permanent" prefetch={false}>
          سجل الحذف الإداري النهائي
        </Link>

        <section className="admin-section">
          {users.length > 0 && <AdminResultsTable
            columns={['المستخدم', 'التواصل', 'الصلاحية', 'حالة الحساب']}
            selectedId={selectedId} onOpen={setSelectedId}
            rows={users.map(user => ({ id: user.id, label: user.name ?? user.email, dirty: userIsDirty(user), cells: [<span key="identity" className="admin-listing-identity"><SellerAvatar alt="" className="size-10 shrink-0 rounded-md object-cover" picture={user.picture} /><strong>{user.name ?? 'مستخدم سوق حمد'}</strong></span>, <span key="contact" className="grid gap-1"><span dir="ltr">{user.email}</span>{user.phoneNumber && <span dir="ltr">{user.phoneNumber}</span>}</span>, roleLabels[user.role] ?? user.role, <AccountBadge key="status" user={user} />] }))}
          />}
          {isLoading && users.length === 0 ? (
            <div className="grid min-h-72 place-items-center rounded-md border bg-card text-sm text-muted-foreground shadow-sm">
              جار تحميل المستخدمين...
            </div>
          ) : users.length === 0 ? (
            <div className="grid min-h-72 place-items-center rounded-md border border-dashed bg-card text-sm text-muted-foreground shadow-sm">
              لا يوجد مستخدمون مطابقون.
            </div>
          ) : (
            users.filter(user => user.id === selectedId).map((user) => {
              const edit = edits[user.id];
              const draft = edit?.draft ?? createUserDraft(user);
              const hasConflicts = Boolean(edit?.conflicts.length);
              const isSaving = savingUserId === user.id;
              const isDeleting = deletingUserId === user.id;
              const isOwnerAccount = user.role === 'owner';
              const isSoftDeleted = Boolean(user.deletedAt);
              const canChangeRole = isOwner && !isOwnerAccount;
              const canDisable =
                !isOwnerAccount &&
                !isSoftDeleted &&
                (isOwner || user.role !== 'admin');
              const isBusy = isSaving || isDeleting;

              return (
                <AdminRecordPreview key={user.id} open title="ملف المستخدم" dirty={userIsDirty(user)} busy={isBusy || Boolean(pendingUserConfirm)}
                  onClose={() => setSelectedId(null)}
                  onPrevious={selectedIndex > 0 ? () => setSelectedId(users[selectedIndex - 1].id) : undefined}
                  onNext={selectedIndex < users.length - 1 ? () => setSelectedId(users[selectedIndex + 1].id) : undefined}>
                {hasConflicts && <div role="alert" className="grid gap-3 rounded-md border border-(--admin-warning)/40 p-3 text-sm">
                  <p>تغيرت بيانات هذا المستخدم أثناء التعديل. راجع البيانات الحالية قبل الحفظ.</p>
                  <dl className="grid gap-2">{edit.conflicts.map(field => <div key={field}>
                    <dt className="font-semibold">{field === 'role' ? 'الصلاحية الحالية' : 'رقم التواصل الحالي'}</dt>
                    <dd>{field === 'role' ? roleLabels[edit.base.role] : edit.base.phoneNumber || 'غير محفوظ'}</dd>
                  </div>)}</dl>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="outline" onClick={() => setEdits(current => ({ ...current,
                      [user.id]: reconcileUserEdit(undefined, current[user.id].base) }))}>استخدام البيانات الحالية</Button>
                    <Button variant="outline" onClick={() => setEdits(current => ({ ...current,
                      [user.id]: { ...current[user.id], conflicts: [] } }))}>الاحتفاظ بتعديلاتي</Button>
                  </div>
                </div>}
                <article className="admin-record">
                  <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
                    <Link
                      className="flex min-w-0 flex-1 items-center gap-3 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      href={`/sellers/${encodeURIComponent(user.id)}?source=admin-users`}
                    >
                      <div className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-md bg-secondary text-primary">
                        <SellerAvatar
                          alt={user.name ?? user.email}
                          className="size-11 object-cover"
                          picture={user.picture}
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <h2 className="truncate text-sm font-bold">{user.name ?? 'مستخدم سوق حمد'}</h2>
                        <p className="truncate text-xs text-muted-foreground">{user.email}</p>
                      </div>
                    </Link>
                    <AccountBadge user={user} />
                  </div>
                  <TechnicalDetails title="معرّف الحساب" value={{ id: user.id }} />

                  <div className="grid min-w-0 gap-3 border-t pt-4 md:grid-cols-3">
                    <h3 className="text-sm font-semibold md:col-span-3">الصلاحيات والتواصل</h3>
                    <label className="grid min-w-0 gap-1 text-sm font-semibold">
                      الدور
                      <select
                        className="h-11 min-w-0 rounded-md border bg-background px-3 text-sm outline-none transition focus:border-ring focus:ring-2 focus:ring-ring/20"
                        name={`user-${user.id}-role`}
                        disabled={isBusy || !canChangeRole}
                        onChange={(event) =>
                          updateDraft(user.id, {
                            role: normalizeRole(event.target.value),
                          })
                        }
                        value={isOwnerAccount ? 'admin' : draft.role}
                      >
                        <option value="user">عميل</option>
                        <option value="moderator">مشرف</option>
                        <option value="admin">مدير</option>
                      </select>
                      {!canChangeRole && (
                        <span className="text-[11px] font-normal text-muted-foreground">
                          {isOwnerAccount
                            ? 'حساب مالك المنصة محميّ من التعديل.'
                            : 'تغيير الأدوار متاح لمالك المنصة فقط.'}
                        </span>
                      )}
                    </label>
                    <label className="grid min-w-0 gap-1 text-sm font-semibold md:col-span-2">
                      رقم التواصل الرسمي
                      <div className="flex min-w-0 gap-2">
                        <input
                          className="h-11 min-w-0 flex-1 rounded-md border bg-background px-3 text-left text-sm font-medium outline-none transition focus:border-ring focus:ring-2 focus:ring-ring/20"
                          dir="ltr"
                          disabled={isBusy || isOwnerAccount || user.phoneManaged}
                          inputMode="tel"
                          name={`user-${user.id}-phoneNumber`}
                          onChange={(event) =>
                            updateDraft(user.id, {
                              phoneNumber: event.target.value,
                            })
                          }
                          placeholder="05xxxxxxxx"
                          type="tel"
                          value={draft.phoneNumber}
                        />
                        {!user.phoneManaged && <Button
                          className="rounded-md"
                          disabled={isBusy || isOwnerAccount || hasConflicts || !draft.phoneNumber}
                          onClick={() => void saveUser(user.id, '')}
                          type="button"
                          variant="outline"
                        >
                          حذف
                        </Button>}
                      </div>
                    </label>
                  </div>

                  <div className="admin-user-facts grid min-w-0 gap-2 text-xs text-muted-foreground sm:grid-cols-2 lg:grid-cols-3">
                    <div className="flex min-w-0 items-center gap-2 rounded-md bg-background px-2.5 py-1.5">
                      <Megaphone className="size-4 text-primary" />
                      <Link className="hover:text-primary hover:underline" href={`/admin/listings?sellerId=${encodeURIComponent(user.id)}`} prefetch={false}>الإعلانات: {formatNumber(user.counts.listings)}</Link>
                    </div>
                    <div className="flex min-w-0 items-center gap-2 rounded-md bg-background px-2.5 py-1.5">
                      <MessageCircle className="size-4 text-primary" />
                      المحادثات: {formatNumber(user.counts.conversations)}
                    </div>
                    <div className="flex min-w-0 items-center gap-2 rounded-md bg-background px-2.5 py-1.5">
                      <Percent className="size-4 text-primary" />
                      <Link className="hover:underline" href={`/admin/commissions?sellerId=${encodeURIComponent(user.id)}`}>رسوم المنصة: {formatNumber(user.counts.commissions)}</Link>
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-md bg-background px-2.5 py-1.5">
                      <Phone className="size-4 text-primary" />
                      الرقم: {user.phoneManaged ? user.phoneVerifiedAt ? 'موثق' : 'غير موثق' : user.phoneNumber ? 'محفوظ' : 'غير محفوظ'}
                      {user.phoneVerifiedAt && <span>تاريخ التوثيق: {formatDate(user.phoneVerifiedAt)}</span>}
                      {user.phoneHistory?.map(entry => <span key={entry.id} className="block">
                        <bdi dir="ltr">{entry.maskedPhone}</bdi> · SMS · {formatDate(entry.verifiedAt)}
                        {adminAccessRole === 'owner' && <button type="button" className="admin-button" onClick={() => { setReviewReason(''); setReveal({ userId: user.id, id: entry.id }); }}>عرض بسبب موثّق</button>}
                      </span>)}
                    </div>
                    <div className="flex min-w-0 items-center gap-2 rounded-md bg-background px-2.5 py-1.5">
                      <BadgeCheck className="size-4 text-primary" />
                      اتفاقية رسوم المنصة: {user.commissionAgreementAccepted ? 'مقبولة' : 'غير مقبولة'}
                    </div>
                    <div className="rounded-md bg-background px-2.5 py-1.5">
                      الرسائل: {formatNumber(user.counts.messages)}
                    </div>
                    {typeof user.counts.userReportsReceived === 'number' && <div className="rounded-md bg-background px-2.5 py-1.5">
                      بلاغات المستخدم: {formatNumber(user.counts.userReportsReceived)}
                    </div>}
                    <div className="rounded-md bg-background px-2.5 py-1.5">
                      آخر تحديث: {formatDate(user.updatedAt)}
                    </div>
                    <div className="rounded-md bg-background px-2.5 py-1.5">
                      التسجيل: {formatDate(user.createdAt)}
                    </div>
                    <div className="px-2.5 py-1.5">آخر نشاط: {formatDate(user.lastActiveAt)}</div>
                    {user.deletedAt && <div className="px-2.5 py-1.5">الإغلاق: {formatDate(user.deletedAt)}</div>}
                    {user.archiveUntil && <div className="px-2.5 py-1.5">نهاية مدة الاحتفاظ: {formatDate(user.archiveUntil)}</div>}
                    {user.retentionActive && adminAccessRole === 'owner' &&
                      <p className="col-span-full text-sm">الحذف النهائي غير متاح خلال مدة الاحتفاظ. عند انتهائها، حدّث القائمة للتحقق من إمكانية الحذف.</p>}
                  </div>
                  <nav className="flex flex-wrap gap-4 text-sm text-primary underline" aria-label="سجلات العميل">
                    <Link href={`/admin/moderation?reporterId=${encodeURIComponent(user.id)}`}>بلاغات قدّمها</Link>
                    <Link href={`/admin/moderation?targetUserId=${encodeURIComponent(user.id)}`}>بلاغات عليه وعلى إعلاناته</Link>
                    <Link href={`/admin/audit-log?targetType=user&targetId=${encodeURIComponent(user.id)}`}>سجل إجراءات الحساب</Link>
                  </nav>

                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-t pt-3">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                        <ShieldCheck className="size-4 text-primary" />
                        أي تعديل إداري يتم تسجيله في سجل الإدارة.
                      </div>
                      <Button asChild className="rounded-md" size="sm" variant="outline">
                        <Link href={`/sellers/${encodeURIComponent(user.id)}?source=admin-users`}>
                          <ExternalLink className="size-4" />
                          عرض صفحة المعلن
                        </Link>
                      </Button>
                    </div>
                    <details className="admin-sensitive-actions"><summary>الإجراءات الحساسة</summary><div className="mt-3 flex flex-wrap gap-2">
                    {isOwner && !isOwnerAccount && user.id !== adminUserId && user.phoneVerifiedAt && user.closedBy !== 'self' && (
                      <Button
                        disabled={isBusy || userIsDirty(user)}
                        onClick={() => setPendingUserConfirm({ user, action: 'unlink' })}
                        type="button"
                        variant="outline"
                      >
                        {isDeleting && userAction === 'unlink' ? 'جارٍ فك الارتباط…' : 'فك ارتباط رقم الجوال'}
                      </Button>
                    )}
                    {canDisable && (
                      <Button
                        className="rounded-md border-destructive/40 text-destructive hover:bg-(--admin-danger-background)"
                        disabled={isBusy}
                        onClick={() =>
                          setPendingUserConfirm({ user, action: 'soft' })
                        }
                        type="button"
                        variant="outline"
                      >
                        <Trash2 className="size-4" />
                        {isDeleting && userAction === 'disable' ? 'جار التعطيل...' : 'تعطيل الحساب'}
                      </Button>
                    )}
                    {isOwner && isSoftDeleted && !isOwnerAccount && user.closedBy !== 'self' ? (
                      <Button
                        className="rounded-md"
                        disabled={isBusy}
                        onClick={() =>
                          setPendingUserConfirm({ user, action: 'restore' })
                        }
                        type="button"
                        variant="outline"
                      >
                        {isDeleting && userAction === 'restore' ? 'جار التفعيل...' : 'إعادة تفعيل الحساب'}
                      </Button>
                    ) : null}
                    {adminAccessRole === 'owner' && isSoftDeleted && !isOwnerAccount ? (
                      <Button
                        className="rounded-md border-(--admin-danger-fill) bg-(--admin-danger-fill) text-white hover:bg-(--admin-danger-fill)/90"
                        disabled={isBusy || user.retentionActive}
                        onClick={() =>
                          setPendingUserConfirm({ user, action: 'permanent' })
                        }
                        type="button"
                      >
                        <Trash2 className="size-4" />
                        {isDeleting && userAction === 'permanent' ? 'جار الحذف النهائي...' : 'حذف نهائي'}
                      </Button>
                    ) : null}
                    </div></details>
                    <Button
                      className="rounded-md bg-primary hover:bg-primary/90"
                      disabled={isBusy || isOwnerAccount || hasConflicts}
                      onClick={() => void saveUser(user.id)}
                      type="button"
                    >
                      <Save className="size-4" />
                      {isSaving ? 'جار الحفظ...' : 'حفظ التعديلات'}
                    </Button>
                  </div>
                </article>
                </AdminRecordPreview>
              );
            })
          )}

          {pagination?.hasMore && (
            <div>
              <div
                ref={usersLoadMoreRef}
                aria-hidden="true"
                className="h-24 w-full"
              />
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
