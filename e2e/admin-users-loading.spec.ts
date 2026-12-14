import { expect, test } from '@playwright/test';
import { customer, pagination, prepare } from './helpers/admin-presentation-fixture';

test('admin phone searches preserve scope and keep full numbers out of URLs', async ({ page, baseURL }) => {
  await prepare(page, baseURL!);
  const number = '+966500000081';
  const local = '٠٥٠ ٠٠٠ ٠٠٨١';
  const sent: string[] = [];
  page.on('request', request => { sent.push(decodeURIComponent(request.url())); });
  for (const [section, field] of [
    ['users', 'userSearch'], ['listings', 'listingSearch'], ['moderation', 'query'],
    ['commissions', 'query'], ['audit-log', 'query'],
  ]) {
    await page.goto('/admin/' + section);
    const form = page.locator('form.admin-filterbar');
    await form.locator('[name="' + field + '"]').fill(local);
    if (section === 'audit-log') {
      await form.locator('[name="action"]').selectOption('account:unlink');
      await form.locator('[name="admin"]').fill('0500000082');
    }
    const observed = page.waitForRequest(req => new URL(req.url()).pathname === '/api/admin/' + section &&
      req.headers()['x-admin-contact-search'] === number);
    await form.getByRole('button', { name: 'بحث', exact: true }).click();
    const req = await observed;
    const params = new URL(req.url()).searchParams;
    expect(params.has('query')).toBe(false);
    if (section === 'audit-log') {
      expect(params.get('action')).toBe('account:unlink');
      expect(params.has('admin')).toBe(false);
      expect(req.headers()['x-admin-contact-search-admin']).toBe('+966500000082');
      await expect(page.getByText(/فك الارتباط المسجّلة/)).toBeVisible();
    }
    const reset = page.waitForRequest(req => new URL(req.url()).pathname === '/api/admin/' + section &&
      !req.headers()['x-admin-contact-search']);
    await form.getByRole('button', { name: 'مسح الفلاتر' }).click();
    await reset;
    await expect(form.locator('[name="' + field + '"]')).toHaveValue('');
  }
  await page.getByRole('button', { name: 'البحث في أقسام الإدارة', exact: true }).click();
  await page.getByRole('combobox', { name: 'بحث في أقسام الإدارة' }).fill(number);
  const observed = page.waitForRequest(req => new URL(req.url()).pathname === '/api/admin/users' &&
    req.headers()['x-admin-contact-search'] === number);
  await page.getByRole('option', { name: 'البحث عن العميل برقم الجوال' }).click();
  await observed;
  await expect(page).toHaveURL(/\/admin\/users$/);
  await expect(page.locator('[name="userSearch"]')).toHaveValue(number);
  await page.getByRole('button', { name: 'البحث في أقسام الإدارة', exact: true }).click();
  await page.getByRole('combobox', { name: 'بحث في أقسام الإدارة' }).fill('0500000082');
  const repeated = page.waitForRequest(req => new URL(req.url()).pathname === '/api/admin/users' &&
    req.headers()['x-admin-contact-search'] === '+966500000082');
  await page.getByRole('option', { name: 'البحث عن العميل برقم الجوال' }).click();
  await repeated;
  await expect(page.locator('[name="userSearch"]')).toHaveValue('+966500000082');
  expect(sent.some(url => /50000008[12]|٠٠٨١/.test(url))).toBe(false);
});

test('a moderator retains ordinary search without customer phone lookup', async ({ page, baseURL }) => {
  await prepare(page, baseURL!, 'moderator');
  await page.goto('/admin/listings');
  await expect(page.getByLabel('بحث الإعلانات')).toHaveAttribute('placeholder', /رقم الإعلان/);
  await expect(page.getByLabel('بحث الإعلانات')).not.toHaveAttribute('placeholder', /الجوال/);
  await page.getByRole('button', { name: 'البحث في أقسام الإدارة', exact: true }).click();
  const input = page.getByRole('combobox', { name: 'بحث في أقسام الإدارة' });
  await input.fill('0500000081');
  await expect(page.getByRole('option', { name: 'البحث عن العميل برقم الجوال' })).toHaveCount(0);
  await input.fill('البلاغات');
  await expect(page.getByRole('option', { name: 'البلاغات والأدلة' })).toBeVisible();
});

for (const width of [320, 390, 820, 1440]) {
  test(`user statistics preserve filter position while loading at ${width}`, async ({ page, baseURL }) => {
    await prepare(page, baseURL!);
    await page.route('**/api/realtime/stream**', route => route.fulfill({
      contentType: 'text/event-stream', body: 'retry: 60000\nevent: heartbeat\ndata: {}\n\n',
    }));
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/admin/users?**', async route => {
      await pending;
      await route.fulfill({ json: { users: [customer], pagination } });
    });
    await page.setViewportSize({ width, height: 900 });
    try {
      await page.goto('/admin/users');
      const statistics = page.locator('.admin-statistics');
      await expect(page.locator('.admin-topbar button:visible').first()).toBeVisible();
      await expect(statistics).toHaveAttribute('aria-hidden', 'true');
      await expect(statistics).toBeHidden();
      await expect(statistics.locator('.text-xl')).toHaveText(['', '', '']);
      const before = await page.locator('.admin-filterbar').evaluate(element => element.getBoundingClientRect().top);
      release();
      await expect(statistics).toHaveAttribute('aria-hidden', 'false');
      await expect(statistics).toBeVisible();
      await expect(statistics.locator('.text-xl')).toHaveText(['\u0661', '\u0661', '\u0661']);
      await expect(page.locator('.admin-result-row')).toHaveCount(1);
      const after = await page.locator('.admin-filterbar').evaluate(element => element.getBoundingClientRect().top);
      expect(Math.abs(after - before)).toBeLessThanOrEqual(1);
    } finally {
      release();
    }
  });
}

test('customer filters separate administrative and self closure and keep exact record links', async ({ page, baseURL }) => {
  const writes = await prepare(page, baseURL!, 'owner');
  await page.route('**/api/admin/users?**', route => {
    const params = new URL(route.request().url()).searchParams;
    const status = params.get('status');
    const user = status === 'disabled' || status === 'self' ? {
      ...customer, deletedAt: customer.updatedAt, closedBy: status === 'disabled' ? 'admin' : 'self',
      archiveUntil: '2026-11-16T10:00:00.000Z', retentionActive: true,
    } : customer;
    return route.fulfill({ json: { users: [user], pagination: { ...pagination, total: 1 } } });
  });
  await page.goto('/admin/users?status=active&recent=1');
  const form = page.getByRole('form', { name: 'تصفية العملاء' });
  await expect(form.locator('[name="recent"]')).toHaveValue('1');
  await expect(page.locator('.admin-status').filter({ hasText: 'نشط' }).first()).toBeVisible();
  await form.getByRole('button', { name: 'مسح الفلاتر' }).click();
  await expect(form.locator('[name="recent"]')).toHaveValue('');
  await form.locator('[name="status"]').selectOption('self');
  await expect(page.locator('.admin-status').filter({ hasText: 'محذوف ذاتيًا' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'معاينة عميل الاختبار', exact: true }).click();
  const preview = page.getByRole('dialog', { name: 'ملف المستخدم' });
  await expect(preview.getByRole('link', { name: 'بلاغات قدّمها' })).toHaveAttribute('href', '/admin/moderation?reporterId=' + encodeURIComponent(customer.id));
  await preview.locator('summary').filter({ hasText: 'الإجراءات الحساسة' }).click();
  await expect(preview.getByRole('button', { name: 'إعادة تفعيل الحساب' })).toHaveCount(0);
  await expect(preview.getByRole('button', { name: 'حذف نهائي' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await form.locator('[name="status"]').selectOption('disabled');
  await expect(page.locator('.admin-status').filter({ hasText: 'معطّل إداريًا' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'معاينة عميل الاختبار', exact: true }).click();
  await preview.locator('summary').filter({ hasText: 'الإجراءات الحساسة' }).click();
  await expect(preview.getByRole('button', { name: 'إعادة تفعيل الحساب' })).toBeVisible();
  expect(writes).toHaveLength(0);
});

test('linked administration filters are scoped, resettable, and reject reversed ranges', async ({ page, baseURL }) => {
  await prepare(page, baseURL!);
  for (const [path, key, value] of [
    ['commissions', 'sellerId', customer.id],
    ['audit-log', 'action', 'account:permanent'],
    ['moderation', 'targetUserId', customer.id],
  ]) {
    const observed = page.waitForRequest(req => {
      const url = new URL(req.url());
      return url.pathname === '/api/admin/' + path && url.searchParams.get(key) === value;
    });
    await page.goto('/admin/' + path + '?' + new URLSearchParams({ [key]: value }));
    await observed;
    const form = page.locator('form.admin-filterbar');
    await expect(form.locator('[name="' + key + '"]')).toHaveValue(value);
    if (!await form.locator('details').evaluate(element => element.hasAttribute('open'))) await form.locator('summary').click();
    await form.locator('[name="from"]').fill('2026-12-03');
    await form.locator('[name="to"]').fill('2026-12-01');
    await form.getByRole('button', { name: 'بحث', exact: true }).click();
    await expect(form.getByRole('alert')).toBeVisible();
    await form.getByRole('button', { name: 'مسح الفلاتر' }).click();
    await expect(form.locator('[name="' + key + '"]')).toHaveValue('');
    await expect(form.getByRole('alert')).toHaveCount(0);
  }
});
