import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { GET as readMaintenance, POST as runMaintenanceCleanup } from '@/app/api/admin/maintenance/route';
import { signMaintenancePreview, verifyMaintenancePreview } from '@/lib/admin/maintenance';
import { prisma } from '@/lib/db/prisma';
import { createSessionCookie } from '@/lib/auth/session';

function readProjectFile(...segments: string[]) {
  return readFileSync(join(process.cwd(), ...segments), 'utf8');
}

test('admin pages use a stable touch viewport without disabling page scrolling', () => {
  const layout = readProjectFile('app', 'admin', 'layout.tsx');
  const globalCss = readProjectFile('app', 'globals.css');

  assert.match(layout, /className="admin-viewport"/);
  assert.match(
    globalCss,
    /\.admin-viewport\s*\{[^}]*touch-action:\s*pan-x pan-y;/,
  );
  assert.match(
    globalCss,
    /main\[class\*="bg-\[#e8edf3\]"\][^{]*\{[^}]*max-width:\s*100%;[^}]*overflow-x:\s*hidden;/,
  );
  assert.match(
    globalCss,
    /\.admin-viewport header,[\s\S]*\.admin-viewport form[\s\S]*max-width:\s*100%;[\s\S]*min-width:\s*0;/,
  );
  assert.match(
    globalCss,
    /\.admin-viewport \[dir="ltr"\][\s\S]*overflow-wrap:\s*anywhere;/,
  );
  assert.match(
    globalCss,
    /\.admin-viewport > main,[\s\S]*padding-top:\s*var\(--safe-area-top\);/,
  );
  assert.match(
    globalCss,
    /\.admin-viewport > main > div > header:first-child,[\s\S]*top:\s*var\(--safe-area-top\);/,
  );
  assert.doesNotMatch(
    globalCss,
    /\.admin-viewport\s*\{[^}]*touch-action:\s*none;/,
  );
});

test('app pages use in-app confirmations instead of browser dialogs', () => {
  const pages = [
    ['app', 'conversations', 'page.tsx'],
    ['app', 'conversations', '[conversationId]', 'page.tsx'],
    ['app', 'admin', 'users', 'page.tsx'],
    ['app', 'admin', 'listings', 'page.tsx'],
    ['app', 'admin', 'commissions', 'page.tsx'],
    ['app', 'admin', 'moderation', 'page.tsx'],
  ];

  for (const pageSegments of pages) {
    const page = readProjectFile(...pageSegments);

    assert.doesNotMatch(page, /window\.confirm/);
    assert.doesNotMatch(page, /window\.alert/);
  }
});

test('admin dashboard keeps section navigation in the shared sidebar only', () => {
  const page = readProjectFile('app', 'admin', 'page.tsx');
  const sidebar = readProjectFile('components', 'admin', 'admin-shell.tsx');
  assert.doesNotMatch(page, /adminSections|<nav/);
  assert.match(sidebar, /\/admin\/users/);
  assert.match(sidebar, /العملاء/);
});

test('admin users page exposes searchable account control', () => {
  const page = readProjectFile('app', 'admin', 'users', 'page.tsx');

  assert.match(page, /\/api\/admin\/users/);
  assert.match(page, /roleFilter/);
  assert.match(page, /phoneNumber/);
  assert.match(page, /userReportsReceived/);
  assert.match(page, /حذف المستخدم/);
  assert.match(page, /method: 'DELETE'/);
  assert.match(page, /حفظ التعديلات/);
  assert.match(page, /اتفاقية رسوم المنصة/);
  assert.match(page, /appliedQuery/);
  assert.match(page, /setAppliedQuery\(nextQuery\)/);
});

test('admin access revalidation keeps the verified role stable while loading', () => {
  const accessHook = readProjectFile('app', 'admin', 'use-admin-access.ts');
  const verificationStart = accessHook.indexOf(
    'const verifyAdminAccess = useCallback',
  );
  const requestStart = accessHook.indexOf("fetch('/api/auth/session'", verificationStart);
  const beforeRequest = accessHook.slice(verificationStart, requestStart);

  assert.doesNotMatch(beforeRequest, /setRole\(null\)/);
  assert.match(accessHook, /useAuthSession/);
  assert.match(accessHook, /next\.authenticated && hasRequiredRole/);
  assert.doesNotMatch(accessHook, /window\.location\.assign/, 'the admin entry owns explicit sign-in');
});

test('admin dashboard stays focused on required statistics and administrative navigation', () => {
  const dashboard = readProjectFile('app', 'admin', 'page.tsx');
  const usersPage = readProjectFile('app', 'admin', 'users', 'page.tsx');
  const moderationPage = readProjectFile('app', 'admin', 'moderation', 'page.tsx');
  const listingsPage = readProjectFile('app', 'admin', 'listings', 'page.tsx');
  const commissionsPage = readProjectFile('app', 'admin', 'commissions', 'page.tsx');

  assert.doesNotMatch(dashboard, /aria-label="أقسام الإدارة"/);
  assert.match(dashboard, /WorkspaceDashboard/);
  assert.doesNotMatch(dashboard, /admin-work-queue/);
  assert.doesNotMatch(dashboard, /StatCard/);
  assert.doesNotMatch(dashboard, /StatusBlock/);
  assert.match(dashboard, /\/api\/admin\/overview/);
  assert.doesNotMatch(dashboard, /\/hamad-market-logo\.webp/);
  assert.doesNotMatch(usersPage, /\/hamad-market-logo\.webp/);
  assert.doesNotMatch(moderationPage, /\/hamad-market-logo\.webp/);
  assert.doesNotMatch(listingsPage, /\/hamad-market-logo\.webp/);
  assert.doesNotMatch(commissionsPage, /\/hamad-market-logo\.webp/);
  assert.match(dashboard, /إجمالي المستخدمين/);
  assert.match(dashboard, /حسابات نشطة خلال 14 يوماً/);
  assert.match(dashboard, /الإعلانات المنشورة/);
  assert.match(dashboard, /البلاغات المفتوحة/);
  assert.match(usersPage, /className="admin-section"/);
  assert.match(usersPage, /className="admin-record"/);
  assert.doesNotMatch(usersPage, /grid gap-4 rounded-md border bg-white p-4 shadow-sm/);
});

test('admin users page keeps long account identifiers inside android pwa viewport', () => {
  const page = readProjectFile('app', 'admin', 'users', 'page.tsx');

  assert.match(page, /<main className="[^"]*overflow-x-hidden/);
  assert.match(page, /<AdminPageHeading/);
  assert.match(page, /className="[^"]*min-w-0 flex-1 items-center gap-3/);
  assert.match(page, /<TechnicalDetails title="معرّف الحساب"/);
  assert.match(page, /className="h-11 min-w-0 rounded-md border bg-background/);
});

test('admin pages verify access before protected admin api requests', () => {
  const pages = [
    ['app', 'admin', 'page.tsx'],
    ['app', 'admin', 'users', 'page.tsx'],
    ['app', 'admin', 'listings', 'page.tsx'],
    ['app', 'admin', 'commissions', 'page.tsx'],
    ['app', 'admin', 'moderation', 'page.tsx'],
    ['app', 'admin', 'site-message', 'page.tsx'],
    ['app', 'admin', 'audit-log', 'page.tsx'],
  ];

  for (const pageSegments of pages) {
    const page = readProjectFile(...pageSegments);
    const guardIndex = page.indexOf('verifyAdminAccess');
    const firstAdminApiIndex = page.indexOf('/api/admin/');

    assert.notEqual(
      guardIndex,
      -1,
      `${pageSegments.join('/')} must use the admin access guard`,
    );
    if (firstAdminApiIndex !== -1) {
      assert.ok(
        guardIndex < firstAdminApiIndex,
        `${pageSegments.join('/')} must verify access before calling admin api`,
      );
    }
  }
});

test('admin api permissions match the intended authority levels', () => {
  const adminOnlyRoutes = [
    ['app', 'api', 'admin', 'overview', 'route.ts'],
    ['app', 'api', 'admin', 'users', 'route.ts'],
    ['app', 'api', 'admin', 'users', '[userId]', 'route.ts'],
    ['app', 'api', 'admin', 'audit-log', 'route.ts'],
    ['app', 'api', 'admin', 'commissions', 'route.ts'],
    ['app', 'api', 'admin', 'commissions', '[commissionId]', 'route.ts'],
  ];
  const moderatorRoutes = [
    ['app', 'api', 'admin', 'listings', 'route.ts'],
    ['app', 'api', 'admin', 'listings', '[listingId]', 'route.ts'],
    ['app', 'api', 'admin', 'moderation', 'route.ts'],
    ['app', 'api', 'admin', 'moderation', 'listings', '[listingId]', 'route.ts'],
    ['app', 'api', 'admin', 'moderation', 'reports', '[reportId]', 'route.ts'],
    ['app', 'api', 'admin', 'moderation', 'user-reports', '[reportId]', 'route.ts'],
    ['app', 'api', 'moderator', 'overview', 'route.ts'],
  ];

  for (const routeSegments of adminOnlyRoutes) {
    const route = readProjectFile(...routeSegments);
    assert.match(route, /hasVerifiedAdminAccess/);
    assert.match(route, /(admin_required|auth_required)/);
  }

  for (const section of ['maintenance', 'site-message']) {
    const ownerRoute = readProjectFile('app', 'api', 'admin', section, 'route.ts');
    assert.match(ownerRoute, /isPlatformOwner/);
    assert.match(ownerRoute, /auth_required/);
    assert.match(ownerRoute, /owner_required/);
  }

  for (const routeSegments of moderatorRoutes) {
    const route = readProjectFile(...routeSegments);
    assert.match(route, /hasVerifiedModeratorAccess/);
    assert.match(route, /(admin_required|auth_required)/);
  }
});

test('customer mutation apis are scoped to the authenticated user', () => {
  const ownedMarketplaceRoutes = [
    ['app', 'api', 'account', 'profile', 'route.ts'],
    ['app', 'api', 'account', 'profile', 'picture', 'route.ts'],
    ['app', 'api', 'marketplace', 'commissions', '[commissionId]', 'route.ts'],
    ['app', 'api', 'marketplace', 'conversations', 'route.ts'],
    ['app', 'api', 'marketplace', 'conversations', '[conversationId]', 'route.ts'],
    ['app', 'api', 'marketplace', 'listings', 'route.ts'],
    ['app', 'api', 'marketplace', 'listings', '[listingId]', 'route.ts'],
    ['app', 'api', 'marketplace', 'listings', '[listingId]', 'favorite', 'route.ts'],
    ['app', 'api', 'marketplace', 'listings', '[listingId]', 'images', 'route.ts'],
    ['app', 'api', 'marketplace', 'listings', '[listingId]', 'images', '[imageId]', 'route.ts'],
    ['app', 'api', 'marketplace', 'listings', '[listingId]', 'reports', 'route.ts'],
    ['app', 'api', 'marketplace', 'users', '[userId]', 'follow', 'route.ts'],
    ['app', 'api', 'marketplace', 'users', '[userId]', 'ratings', 'route.ts'],
  ];

  for (const routeSegments of ownedMarketplaceRoutes) {
    const route = readProjectFile(...routeSegments);
    assert.match(route, /getAuthSession/);
    assert.match(route, /auth_required/);
    assert.match(route, /session\.user\.id/);
  }
});

test('retired profile reports require authentication and never mutate a customer record', () => {
  const route = readProjectFile('app', 'api', 'marketplace', 'users', '[userId]', 'reports', 'route.ts');
  assert.match(route, /getAuthSession/);
  assert.match(route, /auth_required/);
  assert.match(route, /profile_reporting_removed/);
  assert.match(route, /status: 410/);
  assert.doesNotMatch(route, /createUserReport|prisma\./);
});

test('cloud storage deletions stay behind listing permissions and retired maintenance cannot schedule them', () => {
  const adminListingRoute = readProjectFile(
    'app',
    'api',
    'admin',
    'listings',
    '[listingId]',
    'route.ts',
  );
  const maintenanceRoute = readProjectFile(
    'app',
    'api',
    'admin',
    'maintenance',
    'route.ts',
  );
  const imageRoute = readProjectFile(
    'app',
    'api',
    'marketplace',
    'listings',
    '[listingId]',
    'images',
    '[imageId]',
    'route.ts',
  );

  assert.match(adminListingRoute, /hasVerifiedModeratorAccess/);
  assert.match(adminListingRoute, /enqueueImageObjectCleanup\(tx/);
  assert.match(adminListingRoute, /preserveForRecovery: true/);
  assert.match(maintenanceRoute, /isPlatformOwner/);
  assert.match(maintenanceRoute, /maintenance_retired/);
  assert.doesNotMatch(maintenanceRoute, /executeMaintenanceCleanup|executeMarketReset|schedulePendingImageObjectCleanup/);
  const cleanup = readProjectFile('lib', 'admin', 'maintenance.ts');
  assert.match(cleanup, /enqueueImageObjectCleanup/);
  assert.match(cleanup, /imagesQueuedForStorageCleanup/);
  assert.match(imageRoute, /getAuthSession/);
  assert.match(imageRoute, /session\.user\.id/);
  assert.match(imageRoute, /deleteListingImageForSeller/);
});

test('admin realtime subscriptions wait for verified access', () => {
  const pages = [
    ['app', 'admin', 'listings', 'page.tsx'],
    ['app', 'admin', 'commissions', 'page.tsx'],
    ['app', 'admin', 'moderation', 'page.tsx'],
  ];

  for (const pageSegments of pages) {
    const page = readProjectFile(...pageSegments);

    assert.doesNotMatch(page, /enabled:\s*true/);
    assert.match(page, /enabled:\s*isAdminAccessAllowed/);
  }
});

test('admin users api is server-side admin protected and audited', () => {
  const listRoute = readProjectFile('app', 'api', 'admin', 'users', 'route.ts');
  const updateRoute = readProjectFile(
    'app',
    'api',
    'admin',
    'users',
    '[userId]',
    'route.ts',
  );

  assert.match(listRoute, /hasVerifiedAdminAccess/);
  assert.match(listRoute, /userReportsReceived/);
  assert.match(updateRoute, /hasVerifiedAdminAccess/);
  assert.match(updateRoute, /enforceApiRateLimit/);
  assert.match(updateRoute, /admin_user_mutation/);
  assert.match(updateRoute, /cannot_downgrade_self/);
  assert.match(updateRoute, /cannot_delete_self/);
  assert.match(updateRoute, /normalizeContactPhoneNumber/);
  assert.match(updateRoute, /update_user/);
  assert.match(updateRoute, /delete_user/);
  assert.match(updateRoute, /adminAuditLog\.create/);
  assert.match(updateRoute, /requestedMode === 'permanent' && !hasOwnerLevelAdminAccess/);
  assert.match(updateRoute, /account_must_be_disabled_first/);
  assert.match(updateRoute, /deleteUserImagesBestEffort/);
  assert.match(updateRoute, /enqueueImageObjectCleanup\(tx/);
  assert.match(updateRoute, /processImageObjectCleanup/);
});

test('admin listing mutations are server-side protected and rate limited', () => {
  const listingRoute = readProjectFile(
    'app',
    'api',
    'admin',
    'listings',
    '[listingId]',
    'route.ts',
  );

  assert.match(listingRoute, /hasVerifiedModeratorAccess/);
  assert.match(listingRoute, /enforceApiRateLimit/);
  assert.match(listingRoute, /admin_listing_mutation/);
  assert.match(listingRoute, /adminAuditLog\.create/);
  assert.match(listingRoute, /listing_must_be_deleted_first/);
  assert.match(listingRoute, /include:\s*\{\s*images:\s*true,\s*seller:\s*\{\s*select:\s*\{\s*archiveUntil:\s*true/);
  assert.match(listingRoute, /existing\.seller\.archiveUntil > new Date\(\)/);
  assert.match(listingRoute, /enqueueImageObjectCleanup\(tx/);
  assert.match(listingRoute, /preserveForRecovery: true/);
  assert.match(listingRoute, /processImageObjectCleanup\(image\.id, cleanupDeadline\)/);
});

test('moderators can view admin listings without listing mutation controls', () => {
  const listRoute = readProjectFile('app', 'api', 'admin', 'listings', 'route.ts');
  const page = readProjectFile('app', 'admin', 'listings', 'page.tsx');

  assert.match(listRoute, /hasVerifiedModeratorAccess/);
  assert.match(page, /useAdminAccess\('moderator'\)/);
  assert.match(page, /const canManageListings/);
  assert.match(page, /const isEditingDisabled = !canManageListings \|\| isActionPending/);
  assert.match(page, /disabled=\{isEditingDisabled\}/);
  assert.match(page, /\{canManageListings && \(/);
});

test('admin listings return every listing image instead of a partial preview', () => {
  const route = readProjectFile('app', 'api', 'admin', 'listings', 'route.ts');
  const page = readProjectFile('app', 'admin', 'listings', 'page.tsx');

  assert.match(route, /images:\s*\{[\s\S]*orderBy: \[\{ isPrimary: 'desc' \}, \{ createdAt: 'asc' \}\]/);
  assert.doesNotMatch(route, /images:\s*\{[\s\S]{0,160}take: 3/);
  assert.match(page, /listing\.images\.map\(\(image\) =>/);
  assert.match(page, /overflow-x-auto/);
});

test('admin listings search supports listing id lookup', () => {
  const route = readProjectFile('app', 'api', 'admin', 'listings', 'route.ts');
  const page = readProjectFile('app', 'admin', 'listings', 'page.tsx');

  assert.match(route, /id:\s*\{\s*contains:\s*query,\s*mode:\s*'insensitive' as const\s*\}/);
  assert.match(page, /placeholder=\{adminAccessRole === 'moderator' \? '[^']*رقم الإعلان[^']*' : '[^']*رقم الجوال[^']*رقم الإعلان/);
});

test('admin listings offer permanent deletion only for deleted listings', () => {
  const page = readProjectFile('app', 'admin', 'listings', 'page.tsx');

  assert.match(page, /listing\.status === 'deleted'/);
  assert.match(page, /حذف نهائي/);
  assert.match(page, /لا يمكن التراجع عن هذا الإجراء/);
  assert.match(page, /body: JSON\.stringify\(\{ status: 'deleted', \.\.\.\(listing\?\.updatedAt \? \{ expectedUpdatedAt: listing\.updatedAt \}/);
  assert.match(page, /method: 'DELETE'/);
});

test('active commission and moderation mutations remain rate limited while maintenance is retired', () => {
  const commissionRoute = readProjectFile(
    'app',
    'api',
    'admin',
    'commissions',
    '[commissionId]',
    'route.ts',
  );
  const listingModerationRoute = readProjectFile(
    'app',
    'api',
    'admin',
    'moderation',
    'listings',
    '[listingId]',
    'route.ts',
  );
  const reportModerationRoute = readProjectFile(
    'app',
    'api',
    'admin',
    'moderation',
    'reports',
    '[reportId]',
    'route.ts',
  );
  const maintenanceRoute = readProjectFile(
    'app',
    'api',
    'admin',
    'maintenance',
    'route.ts',
  );

  assert.match(commissionRoute, /admin_commission_mutation/);
  assert.match(listingModerationRoute, /moderation_mutation/);
  assert.match(reportModerationRoute, /moderation_report_mutation/);
  assert.match(maintenanceRoute, /maintenance_retired/);
  assert.doesNotMatch(maintenanceRoute, /enforceApiRateLimit|executeMaintenanceCleanup|executeMarketReset/);
});

test('closed moderation reports can be deleted only through moderator-protected routes', () => {
  const listingReportRoute = readProjectFile(
    'app',
    'api',
    'admin',
    'moderation',
    'reports',
    '[reportId]',
    'route.ts',
  );
  const conversationReportRoute = readProjectFile(
    'app',
    'api',
    'admin',
    'moderation',
    'user-reports',
    '[reportId]',
    'route.ts',
  );

  for (const route of [listingReportRoute, conversationReportRoute]) {
    assert.match(route, /export async function DELETE/);
    assert.match(route, /hasVerifiedModeratorAccess/);
    assert.match(route, /report\.status === 'open'/);
    assert.match(route, /report_must_be_closed/);
    assert.match(route, /adminAuditLog\.create/);
  }

  assert.match(listingReportRoute, /tx\.report\.delete/);
  assert.match(conversationReportRoute, /tx\.userReport\.delete/);
  for (const route of [listingReportRoute, conversationReportRoute]) assert.match(route, /assertStaffMutationAccess\(tx/);
});

test('conversation reports stay compact until an administrator opens details', () => {
  const page = readProjectFile('app', 'admin', 'moderation', 'page.tsx');

  assert.match(page, /function ReportSummary/);
  assert.match(page, /عرض التفاصيل/);
  assert.match(page, /تفاصيل البلاغ/);
  assert.match(page, /العودة إلى البلاغات/);
  assert.doesNotMatch(page, /messagePreview|expandedReportId/);
  assert.match(page, /selected.status !== 'open' && canDeleteReports/);
  assert.match(page, /queue.deletionBlocked/);
});

test('retained offline bounded cleanup keeps protected customer and financial data out of its inventory', () => {
  const cleanup = readProjectFile('lib', 'admin', 'maintenance.ts');

  for (const scope of ['purge_deleted_listings', 'closed_reports', 'closed_user_reports', 'search_state']) {
    assert.ok(cleanup.includes(scope));
  }
  for (const table of ['commission', 'conversation', 'userBlock', 'sellerFollow', 'sellerRating', 'pushSubscription', 'siteVisitDaily']) {
    assert.doesNotMatch(cleanup, new RegExp(`(?:prisma|tx)\\.${table}\\.deleteMany`));
  }
  assert.doesNotMatch(cleanup, /(?:prisma|tx)\.listing\.deleteMany\(\s*\)/);
  assert.match(cleanup, /maintenanceBatchSize = 50/);
  assert.match(cleanup, /WHERE blocked IS NULL ORDER BY kind,id LIMIT \$\{maintenanceBatchSize\}/);
  for (const protection of ['evidence', 'commission', 'retention', 'open_report', 'open_user_report', 'active_conversation', 'upload_in_progress', 'request_in_progress']) {
    assert.ok(cleanup.includes(`'${protection}'`));
  }
  assert.match(cleanup, /const cutoff = utcTimestamp\(retentionCutoff\(asOf\)\)/);
  assert.match(cleanup, /'account_archive'/);
  assert.equal(cleanup.match(/"updatedAt">\$\{cutoff\}/g)?.length, 6);
  assert.match(cleanup, /status IN \('reviewed','dismissed'\)/);
  assert.match(cleanup, /verifyMaintenancePreview\(input\.previewToken, input\.actorId, input\.scope\)/);
  assert.match(cleanup, /current\.fingerprint !== claim\.fingerprint/);
  assert.match(cleanup, /prisma\.\$transaction\(async tx/);
  assert.match(cleanup, /pg_advisory_xact_lock/);
  assert.match(cleanup, /FOR UPDATE/);
  assert.match(cleanup, /tx\.listing\.deleteMany\(\{ where: \{ id: \{ in: ids \}, status: 'deleted' \}/);
  assert.match(cleanup, /enqueueImageObjectCleanup\(tx/);
  assert.match(cleanup, /status: 'completed'/);
  assert.doesNotMatch(cleanup, /tx\.adminAuditLog\.deleteMany/);
  assert.match(cleanup, /action: 'maintenance_cleanup'/);
  assert.match(cleanup, /reason: input\.reason/);
});

test('maintenance pages and destructive controls are removed while the owner site message stays independent', () => {
  for (const path of [
    ['app', 'admin', 'maintenance', 'page.tsx'],
    ['app', 'admin', 'maintenance', 'layout.tsx'],
    ['components', 'admin', 'database-explorer.tsx'],
    ['components', 'admin', 'market-reset-panel.tsx'],
  ]) assert.equal(existsSync(join(process.cwd(), ...path)), false, path.join('/'));

  const shell = readProjectFile('components', 'admin', 'admin-shell.tsx');
  const page = readProjectFile('app', 'admin', 'site-message', 'page.tsx');
  assert.doesNotMatch(shell, /\/admin\/maintenance/);
  assert.match(shell, /\/admin\/site-message/);
  assert.match(page, /useAdminAccess\('owner'\)/);
  assert.match(page, /\/api\/admin\/site-message/);
  assert.match(page, /حفظ رسائل التطبيق/);
  assert.doesNotMatch(page, /MarketResetPanel|DatabaseExplorer|cleanupScope|cleanupConfirmation|marketResetConfirmation|\/api\/admin\/maintenance/);
});

function withMaintenanceEnv(
  overrides: Record<string, string | undefined>,
  run: () => Promise<void>,
) {
  const env = process.env as Record<string, string | undefined>;
  const previous = new Map<string, string | undefined>();

  for (const key of Object.keys(overrides)) {
    previous.set(key, env[key]);

    if (overrides[key] === undefined) {
      delete env[key];
    } else {
      env[key] = overrides[key];
    }
  }

  return run().finally(() => {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  });
}

const isolatedMaintenanceEnv = {
  NODE_ENV: 'production',
  SMARTSTORE_MARKETPLACE_STORE: 'database',
  AUTH_SECRET: 'test-admin-maintenance-secret',
  SMARTSTORE_ADMIN_EMAILS: 'owner@example.com',
  DATABASE_URL: undefined,
  DIRECT_URL: undefined,
  SMARTSTORE_RATE_LIMIT_BACKEND: 'memory',
  UPSTASH_REDIS_REST_URL: undefined,
  UPSTASH_REDIS_REST_TOKEN: undefined,
};

function maintenanceReadRequest(email: string | null, role: string) {
  return new Request('https://smartstore.test/api/admin/maintenance', {
    headers: email ? { cookie: createSessionCookie({ id: `google:${email}`, email, role }) } : {},
  });
}

test('retired maintenance API denies non-owners and returns gone to the configured owner without database access', async (t) => {
  const transaction = t.mock.method(prisma, '$transaction', async () => { throw new Error('unexpected_database_access'); });
  await withMaintenanceEnv(isolatedMaintenanceEnv, async () => {
    for (const actor of [
      { email: null, role: 'user', status: 401, error: 'auth_required' },
      { email: 'user@example.com', role: 'user', status: 403, error: 'owner_required' },
      { email: 'moderator@example.com', role: 'moderator', status: 403, error: 'owner_required' },
      { email: 'appointed-admin@example.com', role: 'admin', status: 403, error: 'owner_required' },
      { email: 'owner-claim@example.com', role: 'owner', status: 403, error: 'owner_required' },
      { email: 'owner@example.com', role: 'admin', status: 410, error: 'maintenance_retired' },
    ]) {
      const read = await readMaintenance(maintenanceReadRequest(actor.email, actor.role));
      const write = await runMaintenanceCleanup(new Request('https://smartstore.test/api/admin/maintenance', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(actor.email ? { cookie: createSessionCookie({ id: `google:${actor.email}`, email: actor.email, role: actor.role }) } : {}),
        },
        body: JSON.stringify({ action: 'market_reset', confirmation: 'delete' }),
      }));
      for (const response of [read, write]) {
        assert.equal(response.status, actor.status);
        assert.equal((await response.json()).error, actor.error);
        assert.match(response.headers.get('cache-control') ?? '', /no-store/);
      }
    }
  });
  assert.equal(transaction.mock.callCount(), 0);
});

test('signed cleanup preview binds the owner, scope, contents and expiry', async () => {
  await withMaintenanceEnv(isolatedMaintenanceEnv, async () => {
    const now = Date.now();
    const claim = { actorId: 'owner-test', scope: 'closed_reports' as const, asOf: now, fingerprint: 'a'.repeat(64) };
    const token = signMaintenancePreview(claim);
    assert.deepEqual(verifyMaintenancePreview(token, claim.actorId, claim.scope, now), claim);
    for (const verify of [
      () => verifyMaintenancePreview(token, 'other-owner', claim.scope, now),
      () => verifyMaintenancePreview(token, claim.actorId, 'closed_user_reports', now),
      () => verifyMaintenancePreview(token, claim.actorId, claim.scope, now + 10 * 60_000 + 1),
      () => verifyMaintenancePreview(token, claim.actorId, claim.scope, now - 1),
      () => verifyMaintenancePreview(`${token}tampered`, claim.actorId, claim.scope, now),
      () => verifyMaintenancePreview(`${Buffer.from(JSON.stringify({ ...claim, fingerprint: 'b'.repeat(64) })).toString('base64url')}.${token.split('.')[1]}`, claim.actorId, claim.scope, now),
    ]) assert.throws(verify, (error: unknown) => error instanceof Error && error.message === 'preview_invalid');
  });
});


test('the configured owner account remains protected from appointed admins', () => {
  const updateRoute = readProjectFile(
    'app',
    'api',
    'admin',
    'users',
    '[userId]',
    'route.ts',
  );

  assert.match(updateRoute, /owner_account_protected/);
  assert.match(updateRoute, /owner_required/);
  assert.match(updateRoute, /cannot_delete_self/);
  assert.match(updateRoute, /soft_deleted/);
  assert.match(updateRoute, /deletedAt/);
});

test('the users page lets owner-level admins change roles and protects the owner account', () => {
  const page = readProjectFile('app', 'admin', 'users', 'page.tsx');

  assert.match(page, /adminAccessRole === 'owner' \|\| adminAccessRole === 'admin'/);
  assert.match(page, /canChangeRole/);
  assert.match(page, /isOwnerAccount/);
  assert.match(page, /حساب مالك المنصة محميّ/);
  assert.match(page, /href=\{`\/sellers\/\$\{encodeURIComponent\(user\.id\)\}\?source=admin-users`\}/);
  assert.match(page, /عرض صفحة المعلن/);
});

test('scoped admin roles are enforced consistently by pages and APIs', () => {
  const dashboard = readProjectFile('app', 'admin', 'page.tsx');
  const shell = readProjectFile('components', 'admin', 'admin-shell.tsx');
  const commissionsPage = readProjectFile(
    'app',
    'admin',
    'commissions',
    'page.tsx',
  );
  const commissionsRoute = readProjectFile(
    'app',
    'api',
    'admin',
    'commissions',
    'route.ts',
  );
  const commissionRoute = readProjectFile(
    'app',
    'api',
    'admin',
    'commissions',
    '[commissionId]',
    'route.ts',
  );
  const usersPage = readProjectFile('app', 'admin', 'users', 'page.tsx');
  const userRoute = readProjectFile(
    'app',
    'api',
    'admin',
    'users',
    '[userId]',
    'route.ts',
  );

  assert.match(dashboard, /useAdminAccess\('moderator'\)/);
  assert.match(shell, /href: '\/admin\/commissions'/);
  assert.match(shell, /section\.staff \|\| canManage/);
  assert.match(shell, /adminAccessRole === 'admin' \|\| adminAccessRole === 'owner'/);
  assert.match(commissionsPage, /useAdminAccess\('admin'\)/);
  assert.match(commissionsRoute, /hasVerifiedAdminAccess/);
  assert.match(commissionRoute, /hasVerifiedAdminAccess/);
  assert.match(usersPage, /isOwner && draft\.role !== normalizeRole\(user\.role\) \? \{ role: draft\.role \}/);
  assert.match(userRoute, /hasOwnerLevelAdminAccess = await hasVerifiedAdminAccess/);
  assert.match(userRoute, /parsed\.data\.role !== undefined && !hasOwnerLevelAdminAccess/);
});

test('soft-deleted accounts remain visible to the owner and lose API access', () => {
  const usersPage = readProjectFile('app', 'admin', 'users', 'page.tsx');
  const proxy = readProjectFile('proxy.ts');
  const sessionRoute = readProjectFile(
    'app',
    'api',
    'auth',
    'session',
    'route.ts',
  );

  assert.match(usersPage, /includeDeleted/);
  assert.match(usersPage, /حساب معطّل/);
  assert.match(proxy, /select: \{ deletedAt: true, sessionVersion: true \}/);
  assert.match(proxy, /isSessionVersionCurrent/);
  assert.match(proxy, /clearSessionCookie/);
  assert.match(sessionRoute, /profile\.deletedAt/);
  assert.match(usersPage, /تعطيل الحساب/);
  assert.match(usersPage, /إعادة تفعيل الحساب/);
  assert.match(usersPage, /حذف نهائي/);
  assert.match(usersPage, /accountStatus: 'active'/);
});

test('admin dashboard admits moderators and renders a scoped moderator view', () => {
  const dashboard = readProjectFile('app', 'admin', 'page.tsx');

  assert.match(dashboard, /useAdminAccess\('moderator'\)/);
  assert.match(dashboard, /canManageUsers/);
  assert.match(dashboard, /المؤشرات العامة متاحة لإدارة المنصة فقط/);
  assert.doesNotMatch(dashboard, /\/api\/moderator\/overview/);
});

test('moderator overview api is server-side moderator protected and scoped', () => {
  const route = readProjectFile(
    'app',
    'api',
    'moderator',
    'overview',
    'route.ts',
  );

  assert.match(route, /hasVerifiedModeratorAccess/);
  assert.match(route, /openReports/);
  assert.match(route, /openUserReports/);
  // Must never expose owner/admin-only data such as commissions or users.
  assert.doesNotMatch(route, /commission/i);
  assert.doesNotMatch(route, /prisma\.user\b/);
});

test('admin action pages use floating feedback for mutation results', () => {
  const pages = [
    ['app', 'admin', 'listings', 'page.tsx'],
    ['app', 'admin', 'users', 'page.tsx'],
    ['app', 'admin', 'commissions', 'page.tsx'],
    ['app', 'admin', 'moderation', 'page.tsx'],
    ['app', 'admin', 'site-message', 'page.tsx'],
  ];

  for (const pageSegments of pages) {
    const page = readProjectFile(...pageSegments);

    assert.match(page, /FloatingActionNotice/);
    assert.match(page, /open=\{Boolean\(/);
    assert.match(page, /onDismiss=\{\(\) =>/);
  }

  const listingsPage = readProjectFile('app', 'admin', 'listings', 'page.tsx');

  assert.match(listingsPage, /type PendingAdminListingAction/);
  assert.match(listingsPage, /loading=\{isSaving\}/);
  assert.match(listingsPage, /loading=\{isDeleting\}/);
  assert.match(listingsPage, /loading=\{isPermanentlyDeleting\}/);
});
