import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { prisma } from '@/lib/db/prisma';
import { mockDatabaseMethod } from './helpers/mock-database-method';

import {
  hasPlatformOwnerAccess,
  hasVerifiedAdminAccess,
  hasVerifiedModeratorAccess,
  isPlatformOwner,
} from '@/lib/auth/authorization';
import { GET as getSession } from '@/app/api/auth/session/route';
import { POST as logout } from '@/app/api/auth/logout/route';
import {
  createCommissionAgreementCookie,
  createSessionCookie,
  createSignedSession,
  getAuthSession,
  hasCommissionAgreement,
  isAdminSession,
  isModeratorSession,
  parseCommissionAgreement,
} from '@/lib/auth/session';

function readProjectFile(...segments: string[]) {
  return readFileSync(join(process.cwd(), ...segments), 'utf8');
}

test('local logout is idempotent, keeps the other device and does not broaden admin scope', async t => {
  const store = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'file';
  t.after(() => {
    if (store === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = store;
  });
  const user = { id: 'logout-fixture', email: 'signout@example.test', role: 'admin' };
  const root = 'https://example.test/api/';
  for (const scope of [undefined, 'admin'] as const) {
    const token = createSignedSession(user, scope);
    const second = createSignedSession(user, scope);
    const current = (value: string) => getAuthSession(new Request(root + (scope ? 'admin/users' : 'marketplace/listings'),
      { headers: { authorization: 'Bearer ' + value } }));
    const end = () => logout(new Request(root + 'auth/logout', { method: 'POST', headers: { cookie: 'smartstore_session=' + token } }));
    assert.equal(current(token)?.user.id, user.id);
    if (scope) {
      assert.equal(getAuthSession(new Request(root + 'auth/logout', { headers: { authorization: 'Bearer ' + token } })), null);
      assert.equal(getAuthSession(new Request(root + 'auth/mobile/open', { headers: { authorization: 'Bearer ' + token } })), null);
    }
    assert.equal((await end()).status, 204);
    assert.equal(current(token), null);
    assert.equal((await end()).status, 204);
    assert.equal(current(second)?.user.id, user.id);
  }
});

test('a database outage cannot produce a successful logout before revocation is stored', async t => {
  const store = process.env.SMARTSTORE_MARKETPLACE_STORE;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  t.after(() => {
    if (store === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = store;
  });
  mockDatabaseMethod(t, prisma, '$transaction', async () => { throw new Error('test outage'); });
  const cookie = createSessionCookie({ id: 'db-logout', email: 'db-logout@example.test' });
  const response = await logout(new Request('https://example.test/api/auth/logout', { method: 'POST', headers: { cookie } }));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal((await response.json()).error, 'logout_unavailable');
});

test('creates a signed commission agreement cookie for the 1 percent policy', () => {
  const setCookie = createCommissionAgreementCookie();
  const cookieHeader = setCookie.split(';')[0];
  const request = new Request('http://localhost', {
    headers: { cookie: cookieHeader },
  });

  assert.equal(hasCommissionAgreement(request), true);
});

test('rejects tampered commission agreement cookies', () => {
  assert.equal(parseCommissionAgreement('bad.payload.signature'), null);
});

test('commission agreement endpoint is rate limited before sign-in', () => {
  const agreementRoute = readProjectFile(
    'app',
    'api',
    'auth',
    'commission-agreement',
    'route.ts',
  );

  assert.match(agreementRoute, /enforceApiRateLimit/);
  assert.match(agreementRoute, /commission_agreement/);
});

test('detects admin sessions from configured admin emails', () => {
  process.env.SMARTSTORE_ADMIN_EMAILS = 'owner@example.com, admin@example.com';

  assert.equal(
    isAdminSession({
      user: { id: 'google:admin', email: 'ADMIN@example.com' },
      issuedAt: 1,
      expiresAt: 2,
    }),
    true,
  );
  assert.equal(
    isAdminSession({
      user: { id: 'google:user', email: 'user@example.com' },
      issuedAt: 1,
      expiresAt: 2,
    }),
    false,
  );
});

test('detects admin and moderator roles from the signed session user', () => {
  process.env.SMARTSTORE_ADMIN_EMAILS = '';

  assert.equal(
    isAdminSession({
      user: {
        id: 'google:admin-role',
        email: 'role-admin@example.com',
        role: 'admin',
      },
      issuedAt: 1,
      expiresAt: 2,
    }),
    true,
  );
  assert.equal(
    isAdminSession({
      user: {
        id: 'google:moderator-role',
        email: 'moderator@example.com',
        role: 'moderator',
      },
      issuedAt: 1,
      expiresAt: 2,
    }),
    false,
  );
  assert.equal(
    isModeratorSession({
      user: {
        id: 'google:moderator-role',
        email: 'moderator@example.com',
        role: 'moderator',
      },
      issuedAt: 1,
      expiresAt: 2,
    }),
    true,
  );
});

test('verified authorization fails closed for stale role cookies in database mode', async () => {
  const originalStore = process.env.SMARTSTORE_MARKETPLACE_STORE;
  const originalAdminEmails = process.env.SMARTSTORE_ADMIN_EMAILS;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  process.env.SMARTSTORE_ADMIN_EMAILS = '';

  try {
    const staleAdminSession = {
      user: {
        id: 'google:stale-admin-role',
        email: 'stale-admin@example.com',
        role: 'admin',
      },
      issuedAt: 1,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
    };

    assert.equal(await hasVerifiedAdminAccess(staleAdminSession), false);
    assert.equal(await hasVerifiedModeratorAccess(staleAdminSession), false);
  } finally {
    if (originalStore === undefined) {
      delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    } else {
      process.env.SMARTSTORE_MARKETPLACE_STORE = originalStore;
    }

    if (originalAdminEmails === undefined) {
      delete process.env.SMARTSTORE_ADMIN_EMAILS;
    } else {
      process.env.SMARTSTORE_ADMIN_EMAILS = originalAdminEmails;
    }
  }
});

test('configured owner keeps privileges with an active current database session, but deactivation and restored old sessions fail closed', async t => {
  const originalStore = process.env.SMARTSTORE_MARKETPLACE_STORE;
  const originalAdminEmails = process.env.SMARTSTORE_ADMIN_EMAILS;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  process.env.SMARTSTORE_ADMIN_EMAILS = 'owner@example.com';

  const originalDatabase = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgresql://fixture.invalid/not-used';
  let account = { role: 'user', deletedAt: null as Date | null, sessionVersion: 0 };
  mockDatabaseMethod(t, prisma.user, 'findUnique', async () => account);
  t.after(() => { if (originalDatabase === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = originalDatabase; });
  const ownerSession = { user: { id: 'google:owner', email: 'owner@example.com' }, issuedAt: 1, expiresAt: Math.floor(Date.now()/1000) + 60 };
  try {
    assert.equal(
      await hasVerifiedAdminAccess({
        user: { id: 'google:owner', email: 'owner@example.com' },
        issuedAt: 1,
        expiresAt: Math.floor(Date.now() / 1000) + 60,
      }),
      true,
    );
    account = { ...account, deletedAt: new Date() };
    assert.equal(await hasVerifiedAdminAccess(ownerSession), false);
    account = { ...account, deletedAt: null, sessionVersion: 1 };
    assert.equal(await hasVerifiedAdminAccess(ownerSession), false);
    assert.equal(await hasVerifiedAdminAccess({ ...ownerSession, user: { ...ownerSession.user, sessionVersion: 1 } }), true);
  } finally {
    if (originalStore === undefined) {
      delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    } else {
      process.env.SMARTSTORE_MARKETPLACE_STORE = originalStore;
    }

    if (originalAdminEmails === undefined) {
      delete process.env.SMARTSTORE_ADMIN_EMAILS;
    } else {
      process.env.SMARTSTORE_ADMIN_EMAILS = originalAdminEmails;
    }
  }
});

test('only the configured owner email is treated as the platform owner', () => {
  const originalAdminEmails = process.env.SMARTSTORE_ADMIN_EMAILS;
  process.env.SMARTSTORE_ADMIN_EMAILS = 'owner@example.com';

  try {
    assert.equal(
      isPlatformOwner({
        user: { id: 'google:owner', email: 'OWNER@example.com' },
        issuedAt: 1,
        expiresAt: 2,
      }),
      true,
    );
    assert.equal(
      isPlatformOwner({
        user: {
          id: 'google:appointed-admin',
          email: 'appointed@example.com',
          role: 'admin',
        },
        issuedAt: 1,
        expiresAt: 2,
      }),
      false,
    );
    assert.equal(isPlatformOwner(null), false);
  } finally {
    if (originalAdminEmails === undefined) {
      delete process.env.SMARTSTORE_ADMIN_EMAILS;
    } else {
      process.env.SMARTSTORE_ADMIN_EMAILS = originalAdminEmails;
    }
  }
});

test('appointed admins and moderators never pass the platform owner gate', async t => {
  const originalStore = process.env.SMARTSTORE_MARKETPLACE_STORE;
  const originalAdminEmails = process.env.SMARTSTORE_ADMIN_EMAILS;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  process.env.SMARTSTORE_ADMIN_EMAILS = 'owner@example.com';
  const originalDatabase = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgresql://fixture.invalid/not-used';
  mockDatabaseMethod(t, prisma.user, 'findUnique', async () => ({ role: 'user', deletedAt: null, sessionVersion: 0 }));
  t.after(() => { if (originalDatabase === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = originalDatabase; });

  try {
    const appointedAdmin = {
      user: {
        id: 'google:appointed-admin',
        email: 'appointed@example.com',
        role: 'admin',
      },
      issuedAt: 1,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
    };
    const moderator = {
      user: {
        id: 'google:moderator',
        email: 'moderator@example.com',
        role: 'moderator',
      },
      issuedAt: 1,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
    };
    const owner = {
      user: { id: 'google:owner', email: 'owner@example.com' },
      issuedAt: 1,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
    };

    assert.equal(await hasPlatformOwnerAccess(appointedAdmin), false);
    assert.equal(await hasPlatformOwnerAccess(moderator), false);
    assert.equal(await hasPlatformOwnerAccess(owner), true);
  } finally {
    if (originalStore === undefined) {
      delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    } else {
      process.env.SMARTSTORE_MARKETPLACE_STORE = originalStore;
    }

    if (originalAdminEmails === undefined) {
      delete process.env.SMARTSTORE_ADMIN_EMAILS;
    } else {
      process.env.SMARTSTORE_ADMIN_EMAILS = originalAdminEmails;
    }
  }
});

test('session api exposes the owner role for the configured owner email', async () => {
  const originalStore = process.env.SMARTSTORE_MARKETPLACE_STORE;
  const originalAdminEmails = process.env.SMARTSTORE_ADMIN_EMAILS;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'file';
  process.env.SMARTSTORE_ADMIN_EMAILS = 'owner@example.com';

  try {
    const cookie = createSessionCookie({
      id: 'google:owner',
      email: 'owner@example.com',
    });
    const response = await getSession(
      new Request('https://smartstore.test/api/auth/session', {
        headers: { cookie },
      }),
    );
    const body = await response.json();

    assert.equal(body.user.role, 'owner');
  } finally {
    if (originalStore === undefined) {
      delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    } else {
      process.env.SMARTSTORE_MARKETPLACE_STORE = originalStore;
    }

    if (originalAdminEmails === undefined) {
      delete process.env.SMARTSTORE_ADMIN_EMAILS;
    } else {
      process.env.SMARTSTORE_ADMIN_EMAILS = originalAdminEmails;
    }
  }
});

test('session api reads saved profile name and picture from the database profile', () => {
  const route = readProjectFile('app', 'api', 'auth', 'session', 'route.ts');

  assert.match(route, /name: true/);
  assert.match(route, /picture: true/);
  assert.match(route, /user\.name = profile\.name \?\? undefined/);
  assert.match(route, /user\.picture = profile\.picture \?\? undefined/);
});

test('session api does not expose stale admin role when database verification fails', async () => {
  const originalStore = process.env.SMARTSTORE_MARKETPLACE_STORE;
  const originalAdminEmails = process.env.SMARTSTORE_ADMIN_EMAILS;
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'database';
  process.env.SMARTSTORE_ADMIN_EMAILS = '';
  delete process.env.DATABASE_URL;

  try {
    const cookie = createSessionCookie({
      id: 'google:stale-session-admin',
      email: 'stale-session-admin@example.com',
      role: 'admin',
    });
    const response = await getSession(
      new Request('https://smartstore.test/api/auth/session', {
        headers: { cookie },
      }),
    );
    const body = await response.json();

    assert.equal(body.user.role, 'user');
  } finally {
    if (originalStore === undefined) {
      delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    } else {
      process.env.SMARTSTORE_MARKETPLACE_STORE = originalStore;
    }

    if (originalAdminEmails === undefined) {
      delete process.env.SMARTSTORE_ADMIN_EMAILS;
    } else {
      process.env.SMARTSTORE_ADMIN_EMAILS = originalAdminEmails;
    }

    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
  }
});
