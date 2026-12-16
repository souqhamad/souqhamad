import { expect, test } from '@playwright/test';
import { createSessionCookie } from '@/lib/auth/session';

for (const role of ['owner', 'admin', 'moderator']) {
  test(`existing report details expose evidence and preserve ${role} permissions`, async ({ page, baseURL }, testInfo) => {
    const user = { id: 'evidence-admin', email: role === 'owner' ? 'browser-owner@example.test' : 'evidence-admin@example.test', role };
    const cookie = createSessionCookie(user).split(';')[0].split('=');
    await page.context().addCookies([{ name: cookie[0], value: cookie[1], url: baseURL! }]);
    await page.route('**/api/auth/session', route => route.fulfill({ json: { authenticated: true, user } }));
    const listing = { id: 'evidence-listing', title: 'إعلان محفوظ', sellerId: 'seller', category: 'other', status: 'published' };
    const report = { id: 'evidence-report', listingId: listing.id, reporterId: 'buyer', reason: 'fraud', status: 'open', createdAt: new Date().toISOString(), listing };
    await page.route('**/api/admin/moderation**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/admin/moderation') {
        return route.fulfill({ json: { listings: [], reports: [report], userReports: [] } });
      }
      if (url.searchParams.has('asset')) {
        if (role === 'owner') return route.fulfill({ status: 404 });
        return route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFv8AAAAASUVORK5CYII=', 'base64') });
      }
      if (route.request().method() === 'PATCH') {
        const request = route.request().postDataJSON();
        expect(request.action).toBe('evidence_print');
        expect(request.sections).toEqual(['participants','listing','media','history']);
        return route.fulfill({ json: {
          caseId: '١٢٣٤٥', kind: 'بلاغ إعلان', request, original: report, report,
          preparedAt: report.createdAt, capturedAt: report.createdAt, caseInfo: { status: 'open' },
          participants: [{ role:'المعلن', name:'اسم المعلن المحفوظ', phoneVerified: true, accountStatus: 'active' }],
          statements: Array.from({ length: 65 }, (_, i) => ({ details: 'بيان رقم '+i, reason:'fraud', createdAt:report.createdAt })),
          events: [{ action: 'case.opened', payload: { legacy: false } }], snapshotHash: 'e'.repeat(64),
          assets: [{ id: 'test-image', mediaType: 'image/png' }, { id: 'test-video', mediaType: 'video/mp4' }],
        } });
      }
      return route.fulfill({ json: {
        disposalBlocked: 'يجب إغلاق القضية أولًا.',
        evidenceCase: { id: 'case', status: 'open', captureStatus: 'complete', snapshotHash: 'a'.repeat(64), retainUntil: null, legalHold: false, snapshot: { listing: { ...listing, description: 'الوصف الأصلي وقت البلاغ', price: 100 }, report, participants: [{ id: 'buyer', name: 'المبلّغ' }], messages: [{ id: 'message', senderId: 'seller', body: 'نص محفوظ من المحادثة', createdAt: new Date().toISOString() }] } },
        assets: [{ id: "test-image", status:"stored", mediaType:"image/png" }], events: [{ id: 'event', action: 'case.opened', createdAt: new Date().toISOString(), actorId: null, payload: {} }], page: 1, hasMore: false,
      } });
    });
    await page.goto('/admin/moderation');
  await page.getByRole('link', { name: /عرض التفاصيل/ }).click();
    await page.getByRole('link', { name: 'فتح ملف الأدلة والخطاب' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'اكتمل الحفظ' })).toBeVisible();
    await page.getByRole('button',{name:'الإعلان',exact:true}).click();
    await expect(page.getByText('الوصف الأصلي وقت البلاغ')).toBeVisible();
    await expect(page.getByText('نص محفوظ من المحادثة')).toHaveCount(0);
    await expect(page.getByText('a'.repeat(64))).toHaveCount(0);
    if (role === 'admin' || role === 'owner') {
      await page.getByRole('button',{name:'الخطاب والتنزيل'}).click();
      const prepare = page.getByRole('button', { name: 'معاينة قبل الطباعة' });
      await expect(prepare).toBeDisabled();
      await page.getByLabel('الجهة الطالبة').fill('جهة اختبار');
      await page.getByLabel('مرجع الطلب الرسمي').fill('TEST-123');
      await page.getByLabel('غرض الطلب').fill('اختبار محلي');
      await expect(page.getByRole('button',{name:'تنزيل ملف القضية الكامل'})).toBeVisible();
      await page.getByLabel(/تحقّقت من الجهة/).check();
      await prepare.click();
      const preview = page.getByRole('dialog', { name: 'معاينة ملف البلاغ' });
      await expect(preview).toContainText('بيان رقم 64');
      await expect(preview).toContainText('موثّق');
      await expect(preview).toContainText('حُفظ مقطع مرئي');
      await expect(preview).toContainText('موضع الختم');
      await expect(preview.locator('img[src$="/hamad-market-wordmark.webp"]')).toHaveCount(6);
      await expect(preview).not.toContainText('e'.repeat(64));
      const print = preview.getByRole('button', { name: 'طباعة الخطاب أو حفظه' });
      if (role === 'owner') {
        await expect(preview.getByRole('alert')).toContainText('تعذّر تحميل صورة');
        await expect(print).toBeDisabled();
      } else {
        await expect(print).toBeEnabled();
        await page.evaluate(() => { window.print = () => { document.title = 'print-dialog-requested'; }; });
        await print.click();
        await expect(page).toHaveTitle('print-dialog-requested');
        await page.emulateMedia({ media: 'print' });
        await expect(preview.getByText('بيان رقم 64')).toBeVisible();
        await expect(print).toBeHidden();
        await expect(prepare).toBeHidden();
        if (!testInfo.project.name.startsWith('mobile')) {
          const pdf = await page.pdf({ format: 'A4' });
          if (process.env.LOCAL_ONLY_TESTS==='1' && process.env.SOUQ_PRINT_CHECK==='1')
            await import('node:fs/promises').then(fs=>fs.writeFile(testInfo.outputPath('letter.pdf'),pdf));
          expect(pdf.length).toBeGreaterThan(5000);
        }
        await page.emulateMedia({ media: 'screen' });
      }
      await preview.getByText('إغلاق المعاينة').click();
      await expect(preview).toHaveCount(0);
      await page.getByText('الاحتفاظ والإتلاف', { exact: true }).click();
      const dispose = page.getByRole('button', { name: 'إتلاف الأدلة', exact: true });
      if (role === 'owner' || role === 'admin') await expect(dispose).toBeDisabled();
      else await expect(dispose).toHaveCount(0);
      await page.getByLabel('سبب الإجراء', { exact: true }).fill('سبب إداري موثق للمراجعة');
      await expect(page.getByRole('button', { name: 'تمديد الاحتفاظ' })).toBeEnabled();
      if (role === 'owner' || role === 'admin') {
        await expect(dispose).toBeDisabled();
        await page.getByLabel('تأكيد الإتلاف: إتلاف الأدلة', { exact: true }).fill('إتلاف الأدلة');
        await expect(dispose).toBeDisabled();
        await expect(page.getByText('يجب إغلاق القضية أولًا.')).toBeVisible();
      } else await expect(dispose).toHaveCount(0);
    } else {
      await expect(page.getByRole('button',{name:'الخطاب والتنزيل'})).toHaveCount(0);
      await expect(page.getByText('الاحتفاظ والإتلاف', { exact: true })).toHaveCount(0);
    }
    await page.getByRole('link',{name:'العودة إلى تفاصيل البلاغ'}).click();
    await expect(page.getByRole('button', { name: 'رفض البلاغ', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`evidence-${role}.png`), fullPage: true });
  });
}

test('conversation evidence and its letter exclude all other threads', async ({page,baseURL},testInfo)=>{
  const user = {id:'evidence-admin',email:'evidence-admin@example.test',role:'admin'};
  const [name,value] = createSessionCookie(user).split(';')[0].split('=');
  await page.context().addCookies([{name,value,url:baseURL!}]);
  await page.route('**/api/auth/session',route=>route.fulfill({json:{authenticated:true,user}}));
  const report = {id:'chat-case',status:'open',createdAt:new Date().toISOString(),reason:'conversation_report',
    reporterId:'a',targetUserId:'b',conversationId:'thread',conversation:{id:'thread',listing:{id:'٧٢'}}};
  const thread = {id:'extra',listingId:'٧٣',createdAt:report.createdAt};
  const messages = [{sender:'المبلّغ',body:'نص المحادثة المحفوظة',createdAt:report.createdAt}];
  const extra = [{sender:'المبلّغ عنه',body:'نص الملحق المطلوب',createdAt:report.createdAt}];
  let requests=0;
  await page.route('**/api/admin/moderation**',async route=>{
    const url = new URL(route.request().url());
    if (url.pathname==='/api/admin/moderation') return route.fulfill({json:{listings:[],reports:[],userReports:[report]}});
    if (route.request().method()==='GET') return route.fulfill({json:{
      evidenceCase:{status:'open',captureStatus:'complete',snapshot:{listingId:'٧٢',report,messages}},
      assets:[],events:[],page:1,hasMore:false,
    }});
    const request = route.request().postDataJSON();
    if (request.action==='evidence_related') {
      requests++;
      return route.fulfill({json:{threads:[request.ids?{...thread,messages:extra}:thread],hasMore:false}});
    }
    expect(request.action).toBe('evidence_print');
    expect(request.relatedIds).toBeUndefined();
    return route.fulfill({json:{report,request,caseId:'١٢٣٤',listingId:'٧٢',preparedAt:report.createdAt,
      kind:'بلاغ محادثة',messages,annexes:[{listingId:'٧٣',messages:extra}]}});
  });
  await page.goto('/admin/moderation?reportId=chat-case&sourceType=UserReport&view=evidence');
  await page.getByRole('button',{name:'المحادثة',exact:true}).click();
  await expect(page.getByText('نص المحادثة المحفوظة')).toBeVisible();
  expect(requests).toBe(0);
  await expect(page.getByRole('button',{name:'محادثات أخرى بين الطرفين'})).toHaveCount(0);
  await page.getByRole('button',{name:'الخطاب والتنزيل'}).click();
  await page.getByLabel('الجهة الطالبة').fill('جهة اختبار');
  await page.getByLabel('مرجع الطلب الرسمي').fill('١٢٣');
  await page.getByLabel('غرض الطلب').fill('مراجعة البلاغ');
  await page.getByLabel(/تحقّقت من الجهة/).check();
  await page.getByRole('button',{name:'معاينة قبل الطباعة'}).click();
  const preview=page.getByRole('dialog',{name:'معاينة ملف البلاغ'});
  await expect(preview.getByText('نص المحادثة المحفوظة',{exact:true})).toBeVisible();
  await expect(preview.getByText('نص الملحق المطلوب',{exact:true})).toHaveCount(0);
  expect(requests).toBe(0);
  await expect(preview.getByRole('button',{name:'طباعة الخطاب أو حفظه'})).toBeEnabled();
  if (!testInfo.project.name.startsWith('mobile') && process.env.LOCAL_ONLY_TESTS==='1' && process.env.SOUQ_PRINT_CHECK==='1')
    await page.pdf({format:'A4',path:testInfo.outputPath('conversation.pdf')});
});
