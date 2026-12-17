import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { NextRequest } from 'next/server';

import { proxy } from '@/proxy';
import { GET as startGoogle } from '@/app/api/auth/google/start/route';
import { GET as callbackGoogle, POST as postGoogleCallback } from '@/app/api/auth/google/callback/route';
import { POST as postMobileHandoff } from '@/app/api/auth/mobile/callback/route';
import { GET as readSession } from '@/app/api/auth/session/route';
import { POST as callbackApple } from '@/app/api/auth/apple/callback/route';
import { GET as startApple } from '@/app/api/auth/apple/start/route';
import { createMobileAuthState } from '@/lib/auth/mobile-oauth';
import { createCommissionAgreementCookie, createOauthState, createOauthStateCookie, createSessionCookie, getAuthSession, isOauthStateValid, parseOauthState } from '@/lib/auth/session';

function testEnvironment(overrides: Record<string, string> = {}) {
  const changes = {
    GOOGLE_CLIENT_ID: 'browser-boundary.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'synthetic-browser-boundary-secret',
    NEXT_PUBLIC_APP_URL: 'https://souqhamad.com',
    SMARTSTORE_MARKETPLACE_STORE: 'file',
    SMARTSTORE_RATE_LIMIT_BACKEND: 'memory',
    SMARTSTORE_REALTIME_BACKEND: 'memory',
    SMARTSTORE_PUSH_ENABLED: '0',
    ...overrides,
  };
  const previous = Object.fromEntries(Object.keys(changes).map(key => [key, process.env[key]]));
  Object.assign(process.env, changes);
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

const cookiePair = (cookie: string) => cookie.split(';')[0];
const sessionCookie = (response: Response) => response.headers.getSetCookie().find(value => value.startsWith('smartstore_session='));

test('Google form-post keeps the authorization code out of the callback URL', async () => {
  const restore = testEnvironment();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => String(input) === 'https://oauth2.googleapis.com/token'
    ? Response.json({ access_token: 'synthetic-form-post-access' })
    : Response.json({ sub: 'google-form-post-fixture', email: 'form-post@example.invalid', email_verified: true });
  try {
    const agreement = cookiePair(createCommissionAgreementCookie());
    const started = await startGoogle(new Request('https://souqhamad.com/api/auth/google/start', {
      headers: { cookie: agreement },
    }));
    const authorization = new URL(started.headers.get('location')!);
    assert.equal(authorization.searchParams.get('response_mode'), 'form_post');
    assert.match(started.headers.get('set-cookie')!, /SameSite=None/);
    assert.match(started.headers.get('set-cookie')!, /Secure/);
    const state = authorization.searchParams.get('state')!;
    const callback = await postGoogleCallback(new Request('https://souqhamad.com/api/auth/google/callback', {
      method: 'POST',
      headers: {
        cookie: cookiePair(started.headers.getSetCookie().find(value => value.startsWith('smartstore_oauth_state='))!),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ code: 'single-use-form-post-code', state }),
    }));
    assert.equal(callback.status, 303, 'the browser must not forward the authorization form to the destination');
    assert.ok(sessionCookie(callback));
    assert.equal(new URL(callback.headers.get('location')!).search, '');
    assert.equal(callback.headers.get('referrer-policy'), 'no-referrer');
    assert.match(callback.headers.get('cache-control')!, /no-store/);
  } finally { globalThis.fetch = originalFetch; restore(); }
});

test('Google admin form_post crosses the proxy and signs in only the initiating browser', async () => {
  const owner = 'form-post-owner@example.invalid';
  const restore = testEnvironment({ SMARTSTORE_ADMIN_EMAILS: owner });
  const originalFetch = globalThis.fetch;
  let exchanges = 0;
  globalThis.fetch = async input => {
    if (String(input) === 'https://oauth2.googleapis.com/token') {
      exchanges++;
      return Response.json({ access_token: 'synthetic-admin-form-access' });
    }
    return Response.json({ sub: 'admin-form-post-owner', email: owner, email_verified: true });
  };
  try {
    const started = await startGoogle(new Request('https://souqhamad.com/api/auth/google/start?scope=admin&return_to=%2Fadmin%2Fusers'));
    const authorization = new URL(started.headers.get('location')!);
    const state = authorization.searchParams.get('state')!;
    const browserCookie = cookiePair(started.headers.getSetCookie()[0]);
    const post = async (cookie: string) => {
      const request = new NextRequest(authorization.searchParams.get('redirect_uri')!, {
        method: 'POST',
        headers: { cookie, origin: 'https://accounts.google.com', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
        body: new URLSearchParams({ state, code: 'admin-form-post-code' }),
      });
      const gate = await proxy(request);
      assert.equal(gate.headers.get('x-middleware-next'), '1', 'proxy must pass the form to the state validator');
      const result = await postGoogleCallback(request);
      assert.equal(result.status, 303);
      assert.equal(result.headers.get('location'), 'https://souqhamad.com/admin/users');
      return result;
    };
    for (const cookie of ['', cookiePair(createOauthStateCookie(createOauthState('/admin', 'admin')))]) {
      assert.deepEqual((await post(cookie)).headers.getSetCookie(), []);
    }
    assert.equal(exchanges, 0);
    const signedIn = await post(browserCookie);
    const session = getAuthSession(new Request(signedIn.headers.get('location')!, {
      headers: { cookie: cookiePair(sessionCookie(signedIn)!) },
    }));
    assert.equal(session?.scope, 'admin');
    assert.equal(session?.user.email, owner);
    assert.deepEqual((await post(browserCookie)).headers.getSetCookie(), []);
    assert.equal(exchanges, 1);
  } finally { globalThis.fetch = originalFetch; restore(); }
});

test('mobile Google form-post keeps its short-lived ticket out of callback URLs', async () => {
  const restore = testEnvironment();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => String(input) === 'https://oauth2.googleapis.com/token'
    ? Response.json({ access_token: 'synthetic-mobile-form-post-access' })
    : Response.json({ sub: 'mobile-form-post-fixture', email: 'mobile-form-post@example.invalid', email_verified: true });
  try {
    const state = createMobileAuthState();
    const stateCookie = cookiePair(createOauthStateCookie(state, { sameSite: 'None', secure: true }));
    const googleCallbackRequest = new Request('https://souqhamad.com/api/auth/google/callback', {
      method: 'POST',
      headers: { cookie: stateCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: 'single-use-mobile-form-post-code', state }),
    });
    const googleCallback = await postGoogleCallback(googleCallbackRequest);
    assert.equal(googleCallback.status, 200);
    assert.equal(new URL(googleCallbackRequest.url).search, '');
    assert.equal(googleCallback.headers.get('referrer-policy'), 'no-referrer');
    assert.match(googleCallback.headers.get('cache-control')!, /no-store/);
    assert.match(googleCallback.headers.get('set-cookie')!, /Max-Age=0/);
    const bridgeHtml = await googleCallback.text();
    const ticket = bridgeHtml.match(/name="ticket" value="([^"]+)"/)?.[1];
    assert.ok(ticket);

    const handoffRequest = new Request('https://souqhamad.com/api/auth/mobile/callback', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': 'Mozilla/5.0 (Linux; Android 14) SouqHamadCapacitor',
      },
      body: new URLSearchParams({ ticket }),
    });
    const handoff = await postMobileHandoff(handoffRequest);
    assert.equal(handoff.status, 200);
    assert.equal(new URL(handoffRequest.url).search, '');
    assert.match(await handoff.text(), /intent:\/\/auth\?ticket=/);
    assert.match(handoff.headers.get('referrer-policy')!, /no-referrer/);
    assert.match(handoff.headers.get('cache-control')!, /no-store/);
  } finally { globalThis.fetch = originalFetch; restore(); }
});

test('browser OAuth state requires its matching signed browser cookie', () => {
  const state = createOauthState();
  assert.equal(isOauthStateValid(state, undefined), false);
  assert.equal(isOauthStateValid(state, createOauthState()), false);
  assert.equal(isOauthStateValid('unsigned-state', 'unsigned-state'), false);
  assert.equal(isOauthStateValid(`${state}tampered`, `${state}tampered`), false);
  assert.equal(isOauthStateValid(state, state), true);
  const adminState = createOauthState('/admin', 'admin');
  assert.equal(isOauthStateValid(adminState, adminState), false);
  assert.equal(isOauthStateValid(adminState, adminState, 'admin'), true);
});

test('Google callback rejects missing and different browser cookies before contacting Google', async () => {
  const restore = testEnvironment();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('Unexpected provider request'); };
  try {
    const state = createOauthState('/admin/users');
    const url = `https://souqhamad.com/api/auth/google/callback?code=synthetic-code&state=${encodeURIComponent(state)}`;
    for (const cookie of ['', cookiePair(createOauthStateCookie(createOauthState()))]) {
      const result = await callbackGoogle(new Request(url, { headers: { cookie } }));
      assert.equal(result.status, 307);
      assert.equal(sessionCookie(result), undefined);
      assert.equal(new URL(result.headers.get('location')!).pathname, '/admin/users');
      assert.deepEqual(result.headers.getSetCookie(), []);
    }
    assert.equal(calls, 0);
  } finally { globalThis.fetch = originalFetch; restore(); }
});

test('Google browser callback exchanges a code once across overlapping and repeated requests', async () => {
  const restore = testEnvironment();
  const originalFetch = globalThis.fetch;
  const exchangeStarted = Promise.withResolvers<void>();
  const releaseExchange = Promise.withResolvers<void>();
  let exchanges = 0;
  let profiles = 0;
  globalThis.fetch = async input => {
    if (String(input) === 'https://oauth2.googleapis.com/token') {
      exchanges++;
      if (exchanges === 1) {
        exchangeStarted.resolve();
        await releaseExchange.promise;
      }
      return exchanges === 1 ? Response.json({ access_token: 'synthetic-access-token' })
        : Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    assert.equal(String(input), 'https://www.googleapis.com/oauth2/v3/userinfo');
    profiles++;
    return Response.json({ sub: 'browser-boundary-user', email: 'browser-boundary@example.invalid', email_verified: true });
  };
  try {
    const agreement = cookiePair(createCommissionAgreementCookie());
    const startUrl = 'https://souqhamad.com/api/auth/google/start?return_to=%2Fadmin%2Fusers';
    const started = await startGoogle(new Request(startUrl, { headers: { cookie: agreement } }));
    const state = new URL(started.headers.get('location')!).searchParams.get('state')!;
    const stateCookie = started.headers.getSetCookie().find(value => value.startsWith('smartstore_oauth_state='))!;
    assert.ok(stateCookie);
    const url = `https://souqhamad.com/api/auth/google/callback?code=browser-boundary-once-code&state=${encodeURIComponent(state)}`;
    const request = () => new Request(url, { headers: { cookie: `${agreement}; ${cookiePair(stateCookie)}` } });
    const first = callbackGoogle(request());
    await Promise.race([exchangeStarted.promise, first]);
    try {
      const overlapping = await callbackGoogle(request());
      assert.equal(new URL(overlapping.headers.get('location')!).pathname, '/admin/users');
      assert.deepEqual(overlapping.headers.getSetCookie(), []);
      assert.equal(exchanges, 1);
    } finally {
      releaseExchange.resolve();
    }
    const initial = await first;
    const signedInCookie = sessionCookie(initial);
    assert.ok(signedInCookie);
    assert.equal(new URL(initial.headers.get('location')!).pathname, '/admin/users');
    const replay = await callbackGoogle(request());
    assert.equal(sessionCookie(replay), undefined);
    assert.match(replay.headers.get('cache-control')!, /no-store/);
    assert.deepEqual(replay.headers.getSetCookie(), []);
    const destination = new URL(replay.headers.get('location')!);
    assert.equal(destination.origin, 'https://souqhamad.com');
    assert.equal(destination.pathname, '/admin/users');
    assert.equal(destination.search, '');
    const afterCookieCleared = await callbackGoogle(new Request(url, {
      headers: { cookie: cookiePair(signedInCookie) },
    }));
    assert.equal(new URL(afterCookieCleared.headers.get('location')!).pathname, '/admin/users');
    assert.deepEqual(afterCookieCleared.headers.getSetCookie(), []);
    assert.equal(exchanges, 1);
    assert.equal(profiles, 1);
    const restarted = await startGoogle(new Request(startUrl, { headers: { cookie: agreement } }));
    assert.equal(restarted.status, 302);
    const newState = new URL(restarted.headers.get('location')!).searchParams.get('state');
    assert.ok(newState);
    assert.notEqual(newState, state);
  } finally { globalThis.fetch = originalFetch; restore(); }
});

test('Google administrative sign-in returns to the signed administration destination', async () => {
  const restore = testEnvironment();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => String(input) === 'https://oauth2.googleapis.com/token'
    ? Response.json({ access_token: 'synthetic-admin-return-access' })
    : Response.json({ sub: 'admin-return-fixture', email: 'admin-return@example.invalid', email_verified: true });
  try {
    const agreement = cookiePair(createCommissionAgreementCookie());
    const started = await startGoogle(new Request('https://souqhamad.com/api/auth/google/start?return_to=%2Fadmin%2Fusers', { headers: { cookie: agreement } }));
    const state = new URL(started.headers.get('location')!).searchParams.get('state')!;
    const cookie = `${agreement}; ${cookiePair(createOauthStateCookie(state))}`;
    const response = await callbackGoogle(new Request(`https://souqhamad.com/api/auth/google/callback?code=admin-return-fixture&state=${encodeURIComponent(state)}`, { headers: { cookie } }));
    assert.equal(response.status, 307);
    assert.equal(new URL(response.headers.get('location')!).pathname, '/admin/users');
    assert.ok(sessionCookie(response));
  } finally { globalThis.fetch = originalFetch; restore(); }
});

test('explicit administrative sign-in issues an admin-only session without a customer agreement', async () => {
  const owner = 'scoped-owner@example.invalid';
  const restore = testEnvironment({ SMARTSTORE_ADMIN_EMAILS: owner });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => String(input) === 'https://oauth2.googleapis.com/token'
    ? Response.json({ access_token: 'synthetic-scoped-owner-access' })
    : Response.json({ sub: 'scoped-admin', email: owner, email_verified: true });
  try {
    const started = await startGoogle(new Request('https://souqhamad.com/api/auth/google/start?scope=admin&return_to=%2Fadmin%2Fusers'));
    assert.equal(started.status, 302);
    const authorization = new URL(started.headers.get('location')!);
    assert.equal(authorization.hostname, 'accounts.google.com');
    const state = authorization.searchParams.get('state')!;
    assert.equal(parseOauthState(state)?.scope, 'admin');
    const browserCookie = cookiePair(started.headers.getSetCookie()[0]);
    const callback = new URL('/api/auth/google/callback', 'https://souqhamad.com');
    callback.searchParams.set('state', state);
    callback.searchParams.set('code', 'scoped-owner-code');
    const signedIn = await callbackGoogle(new Request(callback, { headers: { cookie: browserCookie } }));
    assert.equal(new URL(signedIn.headers.get('location')!).pathname, '/admin/users');
    assert.ok(sessionCookie(signedIn));
    const cookie = cookiePair(sessionCookie(signedIn)!);
    const request = (path: string, headers: Record<string, string> = {}) =>
      new Request(new URL(path, 'https://souqhamad.com'), { headers: { cookie, ...headers } });
    assert.equal(getAuthSession(request('/api/admin/users'))?.scope, 'admin');
    assert.equal(getAuthSession(request('/admin/site-message'))?.scope, 'admin');
    const previewAccess = { adminPreview: 'listings' } as const;
    const sellerPreviewAccess = { adminPreview: 'sellers' } as const;
    const listingRequest = request('/listings/example-listing');
    const sellerRequest = request('/sellers/google%3A123456789012345678901?source=admin-users');
    assert.equal(getAuthSession(listingRequest), null);
    assert.equal(getAuthSession(listingRequest, previewAccess)?.scope, 'admin');
    assert.equal(getAuthSession(new Request(listingRequest, { method: 'POST' }), previewAccess), null);
    assert.equal(getAuthSession(sellerRequest), null);
    assert.equal(getAuthSession(sellerRequest, previewAccess), null);
    assert.equal(getAuthSession(sellerRequest, sellerPreviewAccess)?.scope, 'admin');
    assert.equal(getAuthSession(new Request(sellerRequest, { method: 'POST' }), sellerPreviewAccess), null);
    assert.equal(getAuthSession(listingRequest, sellerPreviewAccess), null);
    assert.equal(getAuthSession(request('/api/marketplace/users/example-seller/profile'), sellerPreviewAccess), null);
    assert.equal(getAuthSession(request('/api/marketplace/me/listings'), previewAccess), null);
    assert.equal(getAuthSession(request('/api/marketplace/me/listings', { 'x-souq-hamad-session-scope': 'admin' })), null);
    assert.equal(getAuthSession(request('/api/auth/mobile/open')), null);
    assert.equal((await (await readSession(request('/api/auth/session'))).json()).authenticated, false);
    const adminSession = await (await readSession(request('/api/auth/session', { 'x-souq-hamad-session-scope': 'admin' }))).json();
    assert.equal(adminSession.authenticated, true);
    assert.equal(adminSession.user.role, 'owner');
    assert.equal(adminSession.commissionAgreementAccepted, false);
  } finally { globalThis.fetch = originalFetch; restore(); }
});

test('administrative sign-in denies a customer account before creating a session', async () => {
  const restore = testEnvironment({ SMARTSTORE_ADMIN_EMAILS: 'another-owner@example.invalid' });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => String(input) === 'https://oauth2.googleapis.com/token'
    ? Response.json({ access_token: 'synthetic-non-staff-access' })
    : Response.json({ sub: 'not-admin', email: 'market-user@example.invalid', email_verified: true });
  try {
    const started = await startGoogle(new Request('https://souqhamad.com/api/auth/google/start?scope=admin&return_to=%2Fadmin'));
    const state = new URL(started.headers.get('location')!).searchParams.get('state')!;
    const response = await callbackGoogle(new Request(
      `https://souqhamad.com/api/auth/google/callback?code=scoped-customer-code&state=${encodeURIComponent(state)}`,
      { headers: { cookie: cookiePair(started.headers.getSetCookie()[0]) } },
    ));
    assert.equal(response.status, 403);
    assert.equal(sessionCookie(response), undefined);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  } finally { globalThis.fetch = originalFetch; restore(); }
});

test('admin scope requires an administrative return path and preserves mobile agreement requirements', async () => {
  const restore = testEnvironment();
  try {
    for (const query of ['scope=admin&return_to=%2Ffavorites', 'scope=admin&return_to=%2Fadmin&native_fallback=1']) {
      const response = await startGoogle(new Request(`https://souqhamad.com/api/auth/google/start?${query}`));
      assert.equal(new URL(response.headers.get('location')!).pathname, '/commission-agreement');
    }
  } finally { restore(); }
});

test('Google sign-in without a destination sends only administrative accounts to the admin page', async () => {
  const owner = 'google-owner@example.invalid';
  const restore = testEnvironment({ SMARTSTORE_ADMIN_EMAILS: owner });
  const originalFetch = globalThis.fetch;
  const agreement = cookiePair(createCommissionAgreementCookie());
  try {
    for (const [email, expected] of [[owner, '/admin'], ['google-customer@example.invalid', '/']]) {
      globalThis.fetch = async input => String(input) === 'https://oauth2.googleapis.com/token'
        ? Response.json({ access_token: 'synthetic-sign-in-access' })
        : Response.json({ sub: email, email, email_verified: true });
      const started = await startGoogle(new Request('https://souqhamad.com/api/auth/google/start', { headers: { cookie: agreement } }));
      const state = new URL(started.headers.get('location')!).searchParams.get('state')!;
      const callback = new URL('/api/auth/google/callback', 'https://souqhamad.com');
      callback.searchParams.set('code', 'synthetic-sign-in-code-' + (email === owner ? 'owner' : 'customer'));
      callback.searchParams.set('state', state);
      const cookies = `${agreement}; ${cookiePair(createOauthStateCookie(state))}`;
      const response = await callbackGoogle(new Request(callback, { headers: { cookie: cookies } }));
      assert.ok(sessionCookie(response));
      assert.equal(new URL(response.headers.get('location')!).pathname, expected);
    }
    const ownerCookie = cookiePair(createSessionCookie({ id: 'google:owner', email: owner }));
    const replay = await callbackGoogle(new Request(`https://souqhamad.com/api/auth/google/callback?code=used&state=${encodeURIComponent(createOauthState())}`, { headers: { cookie: ownerCookie } }));
    assert.equal(new URL(replay.headers.get('location')!).pathname, '/admin');
    assert.deepEqual(replay.headers.getSetCookie(), []);
  } finally { globalThis.fetch = originalFetch; restore(); }
});

test('Apple form_post rejects an absent browser binding before external token exchange', async () => {
  const restore = testEnvironment();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('Unexpected provider request'); };
  try {
    const adminState = createOauthState('/admin', 'admin');
    for (const [state, cookie] of [
      [createOauthState(), ''],
      [adminState, cookiePair(createOauthStateCookie(adminState))],
    ]) {
      const response = await callbackApple(new Request('https://souqhamad.com/api/auth/apple/callback', {
        method: 'POST',
        headers: { cookie },
        body: new URLSearchParams({ code: 'apple-code', id_token: 'apple-token', state }),
      }));
      assert.equal(response.status, 400);
      assert.equal(sessionCookie(response), undefined);
    }
    assert.equal(calls, 0);
    const state = createOauthState();
    const cookie = createOauthStateCookie(state, { sameSite: 'None', secure: true });
    assert.match(cookie, /SameSite=None/);
    assert.match(cookie, /Secure/);
    assert.equal(isOauthStateValid(state, state), true);
  } finally { globalThis.fetch = originalFetch; restore(); }
});

test('mobile browser handoff retains its explicit signed-state error callback', async () => {
  const restore = testEnvironment();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    assert.equal(String(input), 'https://oauth2.googleapis.com/token');
    return Response.json({ error: 'invalid_grant' }, { status: 400 });
  };
  try {
    const state = createMobileAuthState();
    const response = await callbackGoogle(new Request(`https://souqhamad.com/api/auth/google/callback?code=mobile-expired-code&state=${encodeURIComponent(state)}`, {
      headers: { cookie: cookiePair(createOauthStateCookie(state)) },
    }));
    const target = new URL(response.headers.get('location')!);
    assert.equal(target.protocol, 'smartstore:');
    assert.equal(target.searchParams.get('error'), 'google_sign_in_expired');
    assert.equal(sessionCookie(response), undefined);
  } finally { globalThis.fetch = originalFetch; restore(); }
});

test('mobile browser callback rejects a signed state stolen from a different browser', async () => {
  const restore = testEnvironment();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('A mismatched browser must not reach the provider'); };
  try {
    const state = createMobileAuthState();
    for (const cookie of ['', cookiePair(createOauthStateCookie(createMobileAuthState()))]) {
      const response = await callbackGoogle(new Request(`https://souqhamad.com/api/auth/google/callback?code=unused&state=${encodeURIComponent(state)}`, { headers: { cookie } }));
      assert.equal(new URL(response.headers.get('location')!).searchParams.get('error'), 'google_invalid_state');
      assert.equal(sessionCookie(response), undefined);
      const posted = await postGoogleCallback(new Request('https://souqhamad.com/api/auth/google/callback', {
        method: 'POST', headers: { cookie }, body: new URLSearchParams({ code: 'unused', state }),
      }));
      assert.equal(posted.status, 303);
      assert.equal(posted.headers.get('location'), response.headers.get('location'));
      assert.deepEqual(posted.headers.getSetCookie(), [], 'a stale form must not clear a newer sign-in');
    }
    assert.equal(calls, 0);
  } finally { globalThis.fetch = originalFetch; restore(); }
});

test('Apple form_post with the matching browser cookie completes its verified sign-in and redirects with GET', async () => {
  const signingKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const identityKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const clientId = 'com.souqhamad.browser.test';
  const restore = testEnvironment({
    APPLE_CLIENT_ID: clientId, APPLE_TEAM_ID: 'browser-test-team', APPLE_KEY_ID: 'browser-test-key',
    APPLE_PRIVATE_KEY: signingKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  });
  const originalFetch = globalThis.fetch;
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'browser-apple-key' })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({ iss: 'https://appleid.apple.com', aud: clientId,
    sub: 'browser-apple-user', email: 'browser-apple@example.invalid', email_verified: true,
    exp: Math.floor(Date.now() / 1000) + 300 })).toString('base64url');
  const token = `${header}.${claims}.${sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), identityKey.privateKey).toString('base64url')}`;
  const requested: string[] = [];
  globalThis.fetch = async input => {
    const url = String(input);
    requested.push(url);
    if (url === 'https://appleid.apple.com/auth/token') return Response.json({ id_token: token });
    assert.equal(url, 'https://appleid.apple.com/auth/keys');
    return Response.json({ keys: [{ ...identityKey.publicKey.export({ format: 'jwk' }), kid: 'browser-apple-key', alg: 'RS256' }] });
  };
  try {
    const agreement = cookiePair(createCommissionAgreementCookie());
    const started = await startApple(new Request('https://souqhamad.com/api/auth/apple/start', { headers: { cookie: agreement } }));
    const state = new URL(started.headers.get('location')!).searchParams.get('state')!;
    const stateCookie = started.headers.getSetCookie().find(value => value.startsWith('smartstore_oauth_state='))!;
    assert.match(stateCookie, /SameSite=None/);
    assert.match(stateCookie, /Secure/);
    const response = await callbackApple(new Request('https://souqhamad.com/api/auth/apple/callback', {
      method: 'POST', headers: { origin: 'https://appleid.apple.com', cookie: `${agreement}; ${cookiePair(stateCookie)}` },
      body: new URLSearchParams({ state, code: 'browser-apple-code', id_token: token }),
    }));
    assert.ok(sessionCookie(response));
    assert.equal(response.status, 303, 'form_post must not replay its POST against the GET-only home page');
    assert.deepEqual(requested, ['https://appleid.apple.com/auth/token', 'https://appleid.apple.com/auth/keys']);
  } finally { globalThis.fetch = originalFetch; restore(); }
});
