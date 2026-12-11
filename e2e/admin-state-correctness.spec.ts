import { expect, test, type Page } from '@playwright/test';
import { customer, listing, now, pagination, prepare } from './helpers/admin-presentation-fixture';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function healthyRealtime(page: Page) {
  // A connected stream must not mask a missed initial load by fallback polling.
  await page.addInitScript(() => {
    class HealthyEventSource {
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() { queueMicrotask(() => this.onopen?.()); }
      addEventListener() {}
      close() {}
    }
    window.EventSource = HealthyEventSource as unknown as typeof EventSource;
  });
}

test('listing filters and history stay in place and bulk delete only submits confirmed rows', async ({ page, baseURL }) => {
  await prepare(page, baseURL!);
  await healthyRealtime(page);
  const first = { ...listing, id: 'first-listing', title: 'إعلان محدد أول', createdAt: now, updatedAt: now };
  const second = { ...first, id: 'second-listing', title: 'إعلان تغيّر', status: 'submitting' };
  const third = { ...first, id: 'third-listing', title: 'إعلان غير محدد' };
  const deleted = { ...first, id: 'deleted-listing', title: 'إعلان محذوف سابقًا', status: 'deleted' };
  const writes: Array<{ path: string; body: unknown }> = [];
  await page.route('**/api/admin/listings**', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'PATCH') {
      writes.push({ path: url.pathname, body: request.postDataJSON() });
      return route.fulfill({ status: url.pathname.endsWith(second.id) ? 409 : 200, json: {} });
    }
    if (url.searchParams.get('view') === 'details') return route.fulfill({ json: {
      counts: { reports: 1, images: 0 }, reports: [{ id: 'linked-report', status: 'open', createdAt: now }], videos: [], videoPreview: null,
      history: { records: [{ id: 'event', action: 'update_listing', targetType: 'listing_activity',
        metadata: { previous: { price: '100' }, updates: { price: '150' } }, createdAt: now, admin: null }], nextPage: null },
    } });
    return route.fulfill({ json: { listings: [first, second, third, deleted], pagination: { ...pagination, total: 4 } } });
  });
  await page.goto('/admin/listings');
  await page.getByText('فلاتر إضافية', { exact: true }).click();
  await page.getByLabel('أقل سعر', { exact: true }).fill('100');
  const filtered = page.waitForRequest(request => new URL(request.url()).searchParams.get('minPrice') === '100');
  await page.getByRole('button', { name: 'بحث', exact: true }).click();
  await filtered;
  await page.getByRole('button', { name: `معاينة ${first.title}`, exact: true }).click();
  const preview = page.getByRole('dialog', { name: 'معاينة الإعلان' });
  await expect(preview.getByText('تاريخ الإنشاء', { exact: true })).toBeVisible();
  await preview.getByText('الوسائط وسجل التغييرات', { exact: true }).click();
  await expect(preview.getByText('الجديد · 150', { exact: true })).toBeVisible();
  await expect(preview.getByRole('link', { name: 'فتح البلاغ' })).toHaveAttribute('href', '/admin/moderation?sourceType=Report&reportId=linked-report');
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();
  await expect(page.getByLabel('أقل سعر', { exact: true })).toHaveValue('100');
  await page.getByRole('checkbox', { name: `تحديد ${first.title}`, exact: true }).check();
  await page.getByRole('checkbox', { name: `تحديد ${second.title}`, exact: true }).check();
  await page.getByRole('checkbox', { name: `تحديد ${deleted.title}`, exact: true }).check();
  await page.getByRole('button', { name: 'حذف المحدد', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: 'تأكيد حذف الإعلانات المحددة' });
  await expect(confirm.getByText(first.title)).toBeVisible();
  await expect(confirm.getByText(second.title)).toBeVisible();
  await expect(confirm.getByText(deleted.title)).toHaveCount(0);
  expect(writes).toHaveLength(0);
  await confirm.getByRole('button', { name: 'حذف المحدد', exact: true }).click();
  await expect(page.getByRole('region', { name: 'نتيجة الحذف' }).getByText('تغيّرت بيانات الإعلان.', { exact: false })).toBeVisible();
  expect(writes).toEqual([first, second].map(record => ({ path: `/api/admin/listings/${record.id}`,
    body: { status: 'deleted', expectedUpdatedAt: now } })));
});

test('bulk permanent deletion only targets confirmed deleted listings and keeps the preview action', async ({ page, baseURL }) => {
  await prepare(page, baseURL!);
  await healthyRealtime(page);
  const archived = { ...listing, id: 'archived', title: 'إعلان محذوف للتأكيد', status: 'deleted', createdAt: now, updatedAt: now };
  const stale = { ...archived, id: 'archived-stale', title: 'إعلان محذوف تغيّر' };
  const unselected = { ...archived, id: 'archived-untouched', title: 'إعلان محذوف خارج التحديد' };
  const active = { ...archived, id: 'published', title: 'إعلان منشور ضمن التحديد', status: 'published' };
  let records = [archived, stale, unselected, active];
  const deletions: Array<{ id: string; version: string | null }> = [];
  await page.route('**/api/admin/listings**', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'DELETE') {
      const id = url.pathname.split('/').at(-1)!;
      deletions.push({ id, version: request.headers()['if-match'] ?? null });
      if (id === stale.id) return route.fulfill({ status: 412, json: { error: 'listing_changed' } });
      records = records.filter(record => record.id !== id);
      return route.fulfill({ json: { status: 'permanently_deleted' } });
    }
    expect(request.method()).toBe('GET');
    return route.fulfill({ json: { listings: records, pagination: { ...pagination, total: records.length } } });
  });

  await page.goto('/admin/listings');
  for (const target of [active, archived, stale]) {
    await page.getByRole('checkbox', { name: `تحديد ${target.title}`, exact: true }).check();
  }
  const action = page.getByRole('button', { name: 'حذف نهائي للمحدد', exact: true });
  const confirmation = page.getByRole('dialog', { name: 'تأكيد الحذف النهائي للمحدد' });
  await action.click();
  await expect(confirmation.getByText(archived.title, { exact: true })).toBeVisible();
  await expect(confirmation.getByText(stale.title, { exact: true })).toBeVisible();
  await expect(confirmation.getByText(active.title, { exact: true })).toHaveCount(0);
  await expect(confirmation.getByText(unselected.title, { exact: true })).toHaveCount(0);
  await confirmation.getByRole('button', { name: 'إلغاء', exact: true }).click();
  expect(deletions).toEqual([]);
  await action.click();
  await confirmation.getByRole('button', { name: 'حذف المحدد نهائيًا', exact: true }).click();

  const results = page.getByRole('region', { name: 'نتيجة الحذف النهائي' });
  await expect(results.getByText('تغيّرت بيانات الإعلان.', { exact: false })).toBeVisible();
  expect(deletions).toEqual([archived, stale].map(target => ({ id: target.id, version: `"${now}"` })));
  await expect(page.getByRole('button', { name: `معاينة ${archived.title}`, exact: true })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: `تحديد ${active.title}`, exact: true })).toBeChecked();
  await page.getByRole('button', { name: `معاينة ${unselected.title}`, exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'معاينة الإعلان' }).getByRole('button', { name: 'حذف نهائي', exact: true })).toBeVisible();
});

test('admin listing media can remove a selected image and the video without removing the listing', async ({ page, baseURL }) => {
  await prepare(page, baseURL!);
  await healthyRealtime(page);
  const still = (id: string, isPrimary: boolean) => ({ id, isPrimary, thumbnailUrl: '/hamad-market-logo.webp' });
  const record = { ...listing, createdAt: now, updatedAt: now, images: [still('image-one', true), still('image-two', false)] };
  const video = { id: 'bd325c02-33ea-4671-bae6-2dd791f5617e', posterUrl: '/hamad-market-logo.webp' };
  const mediaWrites: Array<{ imageIds: string[]; videoId?: string; reason: string; requestId: string }> = [];
  let hasVideo = true;
  await page.route('**/api/admin/listings?**', route => {
    const view = new URL(route.request().url()).searchParams.get('view');
    return view === 'details' ? route.fulfill({ json: {
      counts: { images: record.images.length, reports: 0 }, removableImageIds: record.images.map(image => image.id),
      videos: [], videoPreview: hasVideo ? video : null, history: { records: [], nextPage: null },
    } }) : route.fulfill({ json: { listings: [record], pagination } });
  });
  await page.route(`**/api/admin/moderation/listings/${record.id}/media**`, route => {
    const method = route.request().method();
    if (method !== 'POST') return route.fulfill({ status: 204 });
    const body = route.request().postDataJSON() as (typeof mediaWrites)[number];
    mediaWrites.push(body);
    record.images = record.images.filter(image => !body.imageIds.includes(image.id));
    if (body.videoId === video.id) hasVideo = false;
    return route.fulfill({ json: { ok: true } });
  });

  await page.goto('/admin/listings');
  await page.getByRole('button', { name: `معاينة ${record.title}`, exact: true }).click();
  const preview = page.getByRole('dialog', { name: 'معاينة الإعلان' });
  await preview.getByText('الوسائط وسجل التغييرات', { exact: true }).click();
  await preview.getByRole('checkbox', { name: 'صورة 2', exact: true }).check();
  await preview.getByRole('button', { name: 'حذف الصور المحددة' }).click();
  let confirm = page.getByRole('dialog', { name: /حذف الصور المحددة/ });
  await expect(confirm.getByRole('button', { name: 'تأكيد الحذف' })).toBeDisabled();
  await confirm.getByLabel('سبب الحذف').fill('صورة مكررة');
  await confirm.getByRole('button', { name: 'تأكيد الحذف' }).click();
  await expect(preview.getByText('تم حذف الصور المحددة.')).toBeVisible();
  await expect(preview.getByRole('checkbox', { name: 'صورة 1', exact: true })).toBeVisible();
  await expect(preview.getByRole('checkbox', { name: 'صورة 2', exact: true })).toHaveCount(0);

  await preview.getByRole('button', { name: 'حذف الفيديو', exact: true }).click();
  confirm = page.getByRole('dialog', { name: 'حذف فيديو الإعلان' });
  await confirm.getByRole('button', { name: 'رجوع' }).click();
  expect(mediaWrites).toHaveLength(1);
  await preview.getByRole('button', { name: 'حذف الفيديو', exact: true }).click();
  await confirm.getByLabel('سبب الحذف').fill('مقطع غير متعلق بالإعلان');
  await confirm.getByRole('button', { name: 'تأكيد الحذف' }).click();
  await expect(preview.getByText('تم حذف فيديو الإعلان.')).toBeVisible();
  await expect(preview.getByRole('button', { name: 'حذف الفيديو', exact: true })).toHaveCount(0);
  await expect(preview.locator('[data-admin-status="published"]')).toBeVisible();
  expect(mediaWrites.map(({ requestId, ...target }) => {
    expect(requestId).toMatch(/^[\da-f-]{36}$/);
    return target;
  })).toEqual([
    { imageIds: ['image-two'], reason: 'صورة مكررة' },
    { imageIds: [], videoId: video.id, reason: 'مقطع غير متعلق بالإعلان' },
  ]);
});

test('listings load after delayed initial session verification without waiting for a realtime event', async ({ page, baseURL }) => {
  await prepare(page, baseURL!);
  await healthyRealtime(page);
  const started = deferred(), release = deferred();
  let listingRequests = 0;
  await page.route('**/api/auth/session', async route => {
    started.resolve();
    await release.promise;
    await route.fulfill({ json: { authenticated: true, user: {
      id: 'presentation-admin', email: 'presentation-admin@example.test', role: 'admin',
    } } }).catch(() => {});
  });
  await page.route('**/api/admin/listings?**', route => {
    listingRequests++;
    return route.fulfill({ json: { listings: [listing], pagination } });
  });
  try {
    await page.goto('/admin/listings');
    await started.promise;
    await expect(page.getByText('جارٍ التحقق من الدخول…', { exact: true })).toBeVisible();
    expect(listingRequests).toBe(0);
    release.resolve();
    await expect(page.locator('.admin-result-row')).toHaveCount(1);
    expect(listingRequests).toBeGreaterThan(0);
  } finally { release.resolve(); }
});

for (const screen of ['commissions', 'audit-log']) {
  test(`${screen} schedules its first load when delayed verification grants admin permission`, async ({ page, baseURL }) => {
    await prepare(page, baseURL!, 'moderator');
    await healthyRealtime(page);
    const started = deferred(), release = deferred();
    let grantingAdmin = false;
    await page.route('**/api/auth/session', async route => {
      if (grantingAdmin) { started.resolve(); await release.promise; }
      await route.fulfill({ json: { authenticated: true, user: {
        id: 'presentation-admin', email: 'presentation-admin@example.test', role: grantingAdmin ? 'admin' : 'moderator',
      } } }).catch(() => {});
    });
    try {
      await page.goto(`/admin/${screen}`);
      await expect(page.getByText('هذه الصفحة مخصصة للإدارة فقط.', { exact: true })).toBeVisible();
      grantingAdmin = true;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await started.promise;
      release.resolve();
      if (screen === 'commissions') await expect(page.locator('.admin-record').first()).toBeVisible();
      else await expect(page.getByRole('heading', { name: 'تعديل حالة أو بيانات إعلان', exact: true })).toBeVisible();
      await expect(page.getByText('هذه الصفحة مخصصة للإدارة فقط.', { exact: true })).toHaveCount(0);
    } finally { release.resolve(); }
  });
}

for (const screen of ['users', 'audit-log']) {
  test(`${screen} hides private data on admin demotion and rejects a late response`, async ({ page, baseURL }) => {
    await prepare(page, baseURL!);
    let role = 'admin';
    await page.route('**/api/auth/session', route => route.fulfill({ json: {
      authenticated: true, user: { id: 'presentation-admin', email: 'presentation-admin@example.test', role },
    } }));
    const release = deferred(), started = deferred(), settled = deferred();
    let requests = 0;
    const result = screen === 'users' ? { users: [customer], pagination } : {
      records: [{ id: 'private-audit', action: 'update_user', targetType: 'user', targetId: customer.id,
        metadata: { private_note: 'معلومات إدارية خاصة' }, createdAt: now,
        admin: { id: 'private-admin', name: 'إدارة سرية', email: 'private-admin@example.test' } }], pagination,
    };
    await page.route(`**/api/admin/${screen}?**`, async route => {
      if (++requests > 1) { started.resolve(); await release.promise; }
      await route.fulfill({ json: result }).catch(() => {});
      if (requests > 1) settled.resolve();
    });
    try {
      await page.goto(`/admin/${screen}`);
      const privateText = screen === 'users' ? customer.email : 'إدارة سرية';
      await expect(page.getByText(privateText, { exact: true })).toBeVisible();
      await page.getByRole('button', { name: screen === 'users' ? 'تحديث' : 'بحث', exact: true }).click();
      await started.promise;
      role = 'moderator';
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(page.getByText('هذه الصفحة مخصصة للإدارة فقط.', { exact: true })).toBeVisible();
      await expect(page.getByText(privateText, { exact: true })).toHaveCount(0);
      release.resolve();
      await settled.promise;
      await expect(page.getByText(privateText, { exact: true })).toHaveCount(0);
      await expect(page.locator('.admin-workspace')).toBeVisible();
    } finally { release.resolve(); }
  });
}

test('an appointed admin sees commission totals for all pages', async ({ page, baseURL }) => {
  await prepare(page, baseURL!);
  await page.route('**/api/admin/commissions?**', route => route.fulfill({ json: {
    commissions: [], pagination: { ...pagination, total: 125 },
    summary: { totalDue: 450, totalPaid: 990, totalRecords: 125 },
  } }));
  await page.goto('/admin/commissions');
  const statistics = page.locator('.admin-statistics');
  await expect(statistics.locator('bdi').filter({ hasText: '٤٥٠' }).locator('[data-saudi-riyal-symbol]')).toBeVisible();
  await expect(statistics.locator('bdi').filter({ hasText: '٩٩٠' }).locator('[data-saudi-riyal-symbol]')).toBeVisible();
  await expect(statistics).toContainText('١٢٥');
  await expect(page.getByText('هذه الصفحة مخصصة لمالك المنصة فقط.')).toHaveCount(0);
});

test('deleting a listing preserves an unsaved description without restoring publication on save', async ({ page, baseURL }) => {
  await prepare(page, baseURL!);
  let record = { ...listing, updatedAt: now };
  let revision = 0;
  const writes: Array<Record<string, unknown>> = [];
  await page.route('**/api/admin/listings**', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { listings: [record], pagination } });
    const body = route.request().postDataJSON();
    writes.push(body);
    const { expectedUpdatedAt, ...changes } = body;
    expect(expectedUpdatedAt).toBe(record.updatedAt);
    record = { ...record, ...changes, updatedAt: new Date(Date.parse(now) + ++revision * 1000).toISOString() };
    return route.fulfill({ json: { listing: record } });
  });
  await page.goto('/admin/listings');
  await page.getByRole('button', { name: 'معاينة إعلان الاختبار', exact: true }).click();
  await page.getByLabel('الوصف', { exact: true }).fill('وصف غير محفوظ');
  await page.getByRole('button', { name: 'حذف', exact: true }).click();
  await page.getByRole('dialog', { name: 'تأكيد حذف الإعلان', exact: true }).getByRole('button', { name: 'حذف الإعلان', exact: true }).click();
  await expect(page.locator('select[name$="-status"]')).toHaveValue('deleted');
  await expect(page.getByLabel('الوصف', { exact: true })).toHaveValue('وصف غير محفوظ');
  await page.getByRole('button', { name: 'إغلاق نتيجة إجراء الإدارة', exact: true }).click();
  await page.getByRole('button', { name: 'حفظ', exact: true }).click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1]).toEqual({ description: 'وصف غير محفوظ', expectedUpdatedAt: new Date(Date.parse(now) + 1000).toISOString() });
  expect(record.status).toBe('deleted');
});

test('listing refreshes rebase untouched fields and require review for conflicting local edits', async ({ page, baseURL }) => {
  await prepare(page, baseURL!);
  let record = { ...listing, updatedAt: now };
  const writes: Array<Record<string, unknown>> = [];
  await page.route('**/api/admin/listings**', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { listings: [record], pagination } });
    const body = route.request().postDataJSON();
    writes.push(body);
    record = { ...record, ...body };
    return route.fulfill({ json: { listing: record } });
  });
  await page.goto('/admin/listings');
  await page.getByRole('button', { name: 'معاينة إعلان الاختبار', exact: true }).click();
  await page.getByLabel('العنوان', { exact: true }).fill('عنوان المسودة');
  record = { ...record, description: 'وصف من البائع', updatedAt: '2026-10-17T10:01:00.000Z' };
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByLabel('الوصف', { exact: true })).toHaveValue('وصف من البائع');
  await expect(page.getByLabel('العنوان', { exact: true })).toHaveValue('عنوان المسودة');
  record = { ...record, title: 'عنوان من البائع', updatedAt: '2026-10-17T10:02:00.000Z' };
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByRole('dialog', { name: 'معاينة الإعلان', exact: true })
    .getByRole('alert').getByText('عنوان من البائع', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'حفظ', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'الاحتفاظ بتعديلاتي', exact: true }).click();
  await page.getByRole('button', { name: 'حفظ', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toEqual({ title: 'عنوان المسودة', expectedUpdatedAt: '2026-10-17T10:02:00.000Z' });
});

test('unsubmitted listing filters do not change later pages and focused links ignore prior filters', async ({ page, baseURL }) => {
  await prepare(page, baseURL!);
  const requests: URL[] = [];
  await page.route('**/api/admin/listings?**', route => {
    const url = new URL(route.request().url());
    requests.push(url);
    const pageNumber = Number(url.searchParams.get('page'));
    const focused = url.searchParams.has('listingId');
    const rows = focused ? [listing] : Array.from({ length: 24 }, (_, i) => ({
      ...listing, id: `listing-${pageNumber}-${i}`, title: `إعلان ${pageNumber}-${i}`, status: url.searchParams.get('status') === 'paused' ? 'paused' : 'published',
    }));
    return route.fulfill({ json: { listings: rows, pagination: { ...pagination, page: pageNumber, hasMore: !focused && pageNumber === 1, nextPage: pageNumber === 1 ? 2 : null, total: 48 } } });
  });
  await page.goto('/admin/listings');
  await expect(page.locator('.admin-result-row')).toHaveCount(24);
  await page.getByRole('textbox', { name: 'بحث الإعلانات', exact: true }).fill('فلتر لم يطبق');
  await page.locator('.admin-content > main').evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect.poll(() => requests.some(url => url.searchParams.get('page') === '2')).toBe(true);
  const secondPage = requests.find(url => url.searchParams.get('page') === '2')!;
  expect(secondPage.searchParams.has('query')).toBe(false);
  await page.locator('.admin-content > main').evaluate(element => { element.scrollTop = 0; });
  await page.getByLabel('تصفية حالة الإعلان', { exact: true }).selectOption('paused');
  await expect.poll(() => requests.some(url => url.searchParams.get('status') === 'paused')).toBe(true);
  // Native history updates are handled by Next's useSearchParams, as are same-route notification links.
  await page.evaluate(id => window.history.pushState(null, '', `/admin/listings?listingId=${id}`), listing.id);
  await expect(page.getByRole('dialog', { name: 'معاينة الإعلان', exact: true })).toBeVisible();
  const focused = requests.findLast(url => url.searchParams.get('listingId') === listing.id)!;
  for (const key of ['status', 'query', 'category', 'categoryOption', 'carModel', 'sellerId']) expect(focused.searchParams.has(key)).toBe(false);
});

test('a slow previous user search cannot replace the latest search results', async ({ page, baseURL }) => {
  await prepare(page, baseURL!);
  const release = deferred(), started = deferred(), settled = deferred();
  await page.route('**/api/admin/users?**', async route => {
    const query = new URL(route.request().url()).searchParams.get('query');
    if (query === 'قديم') { started.resolve(); await release.promise; }
    await route.fulfill({ json: { users: [{ ...customer, name: query || customer.name }], pagination } }).catch(() => {});
    if (query === 'قديم') settled.resolve();
  });
  try {
    await page.goto('/admin/users');
    await expect(page.locator('.admin-result-row')).toHaveCount(1);
    await page.locator('input[name="userSearch"]').fill('قديم');
    await page.getByRole('button', { name: 'بحث', exact: true }).click();
    await started.promise;
    await page.locator('input[name="userSearch"]').fill('جديد');
    await page.getByRole('button', { name: 'بحث', exact: true }).click();
    await expect(page.locator('.admin-result-row')).toContainText('جديد');
    release.resolve(); await settled.promise;
    await expect(page.locator('.admin-result-row')).toContainText('جديد');
    await expect(page.locator('.admin-result-row')).not.toContainText('قديم');
  } finally { release.resolve(); }
});

test('site message waits for its initial read and freezes the submitted draft until save completes', async ({ page, baseURL }) => {
  await prepare(page, baseURL!, 'owner');
  const readStarted = deferred(), releaseRead = deferred(), saveStarted = deferred(), releaseSave = deferred();
  const writes: Array<Record<string, unknown>> = [];
  let reads = 0;
  await page.route('**/api/admin/site-message', async route => {
    if (route.request().method() === 'GET') {
      reads++;
      readStarted.resolve(); await releaseRead.promise;
      return route.fulfill({ json: { siteMessage: {
        message: 'الرسالة المحفوظة', type: 'info', isEnabled: false, expiresAt: null,
      } } }).catch(() => {});
    }
    const body = route.request().postDataJSON();
    writes.push(body);
    saveStarted.resolve(); await releaseSave.promise;
    return route.fulfill({ json: { siteMessage: { ...body, message: String(body.message).trim() } } }).catch(() => {});
  });
  try {
    await page.goto('/admin/site-message');
    await readStarted.promise;
    const message = page.getByLabel('نص رسائل التطبيق', { exact: true });
    const type = page.getByRole('combobox', { name: 'نوع الرسالة', exact: true });
    const expiry = page.locator('input[type="datetime-local"]');
    const enabled = page.getByRole('checkbox', { name: 'تفعيل رسائل التطبيق', exact: true });
    const save = page.getByRole('button', { name: 'حفظ رسائل التطبيق', exact: true });
    for (const field of [message, type, expiry, enabled, save]) await expect(field).toBeDisabled();
    releaseRead.resolve();
    await expect(message).toHaveValue('الرسالة المحفوظة');
    await expect(message).toBeEnabled();
    await message.fill('  رسالة جديدة للحفظ  ');
    await save.click(); await saveStarted.promise;
    for (const field of [message, type, expiry, enabled]) await expect(field).toBeDisabled();
    await expect(page.getByRole('button', { name: 'تحديث', exact: true })).toBeDisabled();
    releaseSave.resolve();
    await expect(message).toHaveValue('رسالة جديدة للحفظ');
    await expect(message).toBeEnabled();
    expect(writes).toEqual([{ message: '  رسالة جديدة للحفظ  ', type: 'info', isEnabled: false, expiresAt: null }]);
    expect(reads).toBe(1);
  } finally { releaseRead.resolve(); releaseSave.resolve(); }
});

test('site message refresh and failed save retain every unsaved field and allow retry', async ({ page, baseURL }) => {
  await prepare(page, baseURL!, 'owner');
  await page.clock.install();
  const refreshStarted = deferred(), releaseRefresh = deferred();
  let reads = 0, saves = 0;
  const writes: Array<Record<string, unknown>> = [];
  await page.route('**/api/admin/site-message', async route => {
    if (route.request().method() === 'GET') {
      if (++reads > 1) { refreshStarted.resolve(); await releaseRefresh.promise; }
      return route.fulfill({ json: { siteMessage: {
        message: reads === 1 ? 'رسالة البداية' : 'رسالة أخرى من السيرفر',
        type: 'info', isEnabled: false, expiresAt: null,
      } } }).catch(() => {});
    }
    const body = route.request().postDataJSON();
    writes.push(body);
    if (++saves === 1) return route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } });
    return route.fulfill({ json: { siteMessage: body } });
  });
  try {
    await page.goto('/admin/site-message');
    const message = page.getByLabel('نص رسائل التطبيق', { exact: true });
    const type = page.getByRole('combobox', { name: 'نوع الرسالة', exact: true });
    const expiry = page.locator('input[type="datetime-local"]');
    const enabled = page.getByRole('checkbox', { name: 'تفعيل رسائل التطبيق', exact: true });
    await expect(message).toHaveValue('رسالة البداية');
    await message.fill('مسودة المالك');
    await type.selectOption('warning');
    await expiry.fill('2035-06-01T12:30');
    await enabled.check();
    await page.getByRole('button', { name: 'تحديث', exact: true }).click();
    await refreshStarted.promise;
    await expect(message).toBeDisabled();
    await expect(message).toHaveValue('مسودة المالك');
    releaseRefresh.resolve();
    await expect(message).toBeEnabled();
    await expect(message).toHaveValue('مسودة المالك');
    await expect(type).toHaveValue('warning');
    await expect(expiry).toHaveValue('2035-06-01T12:30');
    await expect(enabled).toBeChecked();
    await page.getByRole('button', { name: 'إغلاق نتيجة إجراء رسائل التطبيق', exact: true }).click();
    const save = page.getByRole('button', { name: 'حفظ رسائل التطبيق', exact: true });
    await save.click();
    const failure = page.getByRole('alert').getByText('تعذر حفظ رسائل التطبيق.', { exact: true });
    await expect(failure).toBeVisible();
    await expect(save).toBeEnabled();
    await expect(message).toHaveValue('مسودة المالك');
    await expect(type).toHaveValue('warning');
    await expect(expiry).toHaveValue('2035-06-01T12:30');
    await expect(enabled).toBeChecked();
    await page.clock.fastForward(8500);
    await expect(failure).toHaveCount(0);
    await save.click();
    await expect.poll(() => writes.length).toBe(2);
    expect(writes[1]).toEqual(writes[0]);
    await expect(message).toBeEnabled();
    const success = page.getByRole('status').getByText('تم حفظ رسائل التطبيق وتفعيلها.', { exact: true });
    await expect(success).toBeVisible();
    await page.clock.fastForward(4500);
    await expect(success).toHaveCount(0);
    expect(reads).toBe(2);
  } finally { releaseRefresh.resolve(); }
});

test('site message initial read failure requires a retry before editing or saving', async ({ page, baseURL }) => {
  await prepare(page, baseURL!, 'owner');
  let reads = 0, writes = 0;
  await page.route('**/api/admin/site-message', async route => {
    if (route.request().method() !== 'GET') { writes++; return route.fulfill({ status: 500, json: {} }); }
    if (++reads === 1) return route.fulfill({ status: 503, json: { error: 'database_unavailable' } });
    return route.fulfill({ json: { siteMessage: { message: 'نجح التحميل', type: 'info', isEnabled: false, expiresAt: null } } });
  });
  await page.goto('/admin/site-message');
  await expect(page.getByRole('alert').getByText('تخزين بيانات التطبيق غير متاح حاليًا.', { exact: true })).toBeVisible();
  await expect(page.getByLabel('نص رسائل التطبيق', { exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'حفظ رسائل التطبيق', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'إغلاق نتيجة إجراء رسائل التطبيق', exact: true }).click();
  await page.getByRole('button', { name: 'تحديث', exact: true }).click();
  await expect(page.getByLabel('نص رسائل التطبيق', { exact: true })).toHaveValue('نجح التحميل');
  await expect(page.getByLabel('نص رسائل التطبيق', { exact: true })).toBeEnabled();
  expect(writes).toBe(0);
});
