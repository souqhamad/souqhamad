import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';

import { fetchWithTimeout } from '@/lib/api/fetch-timeout';
import { claimIdempotencyKeyOnce } from '@/lib/api/idempotency';
import { enforceApiRateLimit } from '@/lib/api/rate-limit';
import { normalizeAuthEmail } from '@/lib/auth/identity';
import {
  clearOauthStateCookie,
  createSessionCookie,
  getAuthSession,
  getOauthState,
  isConfiguredAdminEmail,
  isOauthStateValid,
  parseOauthState,
  sanitizeAuthReturnTo,
  type AuthSessionUser,
} from '@/lib/auth/session';
import { persistGoogleUserRegistration } from '@/lib/auth/google';
import {
  createMobileAuthErrorCallbackUrl,
  createMobileAuthTicket,
  isMobileAuthStateValid,
  parseMobileAuthState,
} from '@/lib/auth/mobile-oauth';
import { getAppBaseUrl } from '@/lib/app-url';
import { noStoreHeaders } from '@/lib/api/no-store';
import { rejectOversizedRequest } from '@/lib/api/request-size';
import { isUrlEncodedFormPost } from '@/lib/security/same-origin';

type GoogleTokenResponse = {
  access_token?: string;
  error?: string;
};

type GoogleUserInfo = {
  sub?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
};

function browserDestination(returnTo: string, user?: AuthSessionUser) {
  if (returnTo !== '/' || !user) return returnTo;
  return user.role === 'admin' || user.role === 'moderator' || isConfiguredAdminEmail(user.email)
    ? '/admin'
    : '/';
}

function redirectAfterGoogleAuth(
  request: Request,
  returnTo: string,
  { sessionCookie, clearState = true }: { sessionCookie?: string; clearState?: boolean } = {},
) {
  const response = NextResponse.redirect(
    new URL(sanitizeAuthReturnTo(returnTo), getAppBaseUrl(request)),
    {
      // Never replay Google's form body against the destination page.
      status: request.method === 'POST' ? 303 : 307,
      headers: { ...noStoreHeaders, 'Referrer-Policy': 'no-referrer' },
    },
  );

  if (sessionCookie) {
    response.headers.append('Set-Cookie', sessionCookie);
  }

  if (clearState) {
    response.headers.append('Set-Cookie', clearOauthStateCookie());
  }
  return response;
}

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function continueMobileAuthPost(request: Request, ticket: string) {
  const action = new URL('/api/auth/mobile/callback', getAppBaseUrl(request)).toString();
  const response = new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>Continue sign-in</title>` +
    `<form id="continue" method="post" action="${escapeHtml(action)}">` +
    `<input type="hidden" name="ticket" value="${escapeHtml(ticket)}">` +
    `<noscript><button type="submit">Continue to Souq Hamad</button></noscript></form>` +
    `<script>document.getElementById('continue').submit()</script></html>`,
    {
      headers: {
        ...noStoreHeaders,
        'Content-Type': 'text/html; charset=utf-8',
        'Referrer-Policy': 'no-referrer',
        'Set-Cookie': clearOauthStateCookie(),
      },
    },
  );
  return response;
}

async function handleCallback(request: Request, params: URLSearchParams) {
  // GET remains available for a callback already in progress during deployment.
  const code = params.get('code');
  const state = params.get('state');
  const mobileState = parseMobileAuthState(state);
  const browserState = parseOauthState(state);
  const browserReturnTo = browserState?.returnTo ?? '/';
  const scope = browserState?.scope;
  const browserFallback = browserState?.returnTo === '/'
    ? browserDestination(browserReturnTo, getAuthSession(request)?.user)
    : browserReturnTo;
  const isMobileStateAttempt = state?.startsWith('mobile:') ?? false;
  const storedState = getOauthState(request);
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();

  const validState = mobileState
    ? isMobileAuthStateValid(state, storedState)
    : isOauthStateValid(state, storedState, scope);

  function redirectToMobileAuthError(error: string) {
    const response = NextResponse.redirect(createMobileAuthErrorCallbackUrl(error), {
      status: request.method === 'POST' ? 303 : 307,
      headers: { ...noStoreHeaders, 'Referrer-Policy': 'no-referrer' },
    });
    if (validState) response.headers.append('Set-Cookie', clearOauthStateCookie());
    return response;
  }

  if (!code || !validState) {
    if (isMobileStateAttempt) {
      return redirectToMobileAuthError('google_invalid_state');
    }

    console.warn('[google_auth] invalid_state');
    // A stale callback must leave any newer login attempt's state cookie intact.
    return redirectAfterGoogleAuth(request, browserFallback, { clearState: validState });
  }

  const rateLimitResponse = await enforceApiRateLimit(request, {
    namespace: 'auth_google_callback',
    maxRequests: 60,
    windowMs: 60_000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  if (!clientId || !clientSecret) {
    console.warn('[google_auth] callback_unavailable=missing_config');
    return new Response('Google sign-in is temporarily unavailable.', {
      status: 503,
    });
  }

  if (!mobileState) {
    // Google only accepts a code once. Claim it after checking browser state,
    // before contacting Google, so concurrent callbacks cannot exchange it twice.
    const codeHash = createHash('sha256').update(code).digest('hex');
    let claimed: boolean;
    try {
      claimed = await claimIdempotencyKeyOnce({ namespace: 'google_oauth_browser_code', actorKey: 'google' }, codeHash);
    } catch {
      console.warn('[google_auth] code_claim_unavailable');
      return new Response('Google sign-in is temporarily unavailable.', {
        status: 503, headers: { 'Cache-Control': 'no-store' },
      });
    }
    if (!claimed) return redirectAfterGoogleAuth(request, browserFallback, { clearState: false });
  }

  const redirectUri = new URL('/api/auth/google/callback', getAppBaseUrl(request));
  let tokenResponse: Response;

  try {
    tokenResponse = await fetchWithTimeout('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri.toString(),
        grant_type: 'authorization_code',
      }),
    });
  } catch {
    console.warn('[google_auth] token_exchange_request_failed');

    if (mobileState) {
      return redirectToMobileAuthError('google_token_exchange_failed');
    }

    return redirectAfterGoogleAuth(request, browserFallback);
  }

  const tokenJson = (await tokenResponse.json().catch(() => null)) as
    | GoogleTokenResponse
    | null;

  if (!tokenResponse.ok || !tokenJson?.access_token) {
    // Provider error fields can echo the authorization code or user input.
    const providerError = tokenJson?.error === 'invalid_grant' ? 'invalid_grant' : 'provider_error';
    console.warn(`[google_auth] token_exchange_failed status=${tokenResponse.status} reason=${providerError}`);

    if (mobileState) {
      return redirectToMobileAuthError(
        providerError === 'invalid_grant'
          ? 'google_sign_in_expired'
          : 'google_token_exchange_failed',
      );
    }

    return redirectAfterGoogleAuth(request, browserFallback);
  }

  let userInfoResponse: Response;

  try {
    userInfoResponse = await fetchWithTimeout(
      'https://www.googleapis.com/oauth2/v3/userinfo',
      {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` },
      },
    );
  } catch {
    if (mobileState) {
      return redirectToMobileAuthError('google_profile_failed');
    }

    return new Response('Google account email could not be verified.', {
      status: 502,
    });
  }

  const userInfo = (await userInfoResponse.json().catch(() => null)) as
    | GoogleUserInfo
    | null;

  if (
    !userInfoResponse.ok ||
    !userInfo?.sub ||
    !userInfo.email ||
    (scope === 'admin' ? userInfo.email_verified !== true : userInfo.email_verified === false)
  ) {
    if (mobileState) {
      return redirectToMobileAuthError('google_profile_failed');
    }

    return new Response('Google account email could not be verified.', {
      status: 502,
    });
  }

  const user: AuthSessionUser = {
    id: `google:${userInfo.sub}`,
    email: normalizeAuthEmail(userInfo.email),
    name: userInfo.name,
    picture: userInfo.picture,
  };
  let registeredUser = user;

  try {
    registeredUser = await persistGoogleUserRegistration(request, user, scope);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'UnknownError';

    if (errorMessage === 'ADMIN_ACCESS_REQUIRED') {
      return new Response('هذا الحساب لا يملك صلاحية الإدارة.', {
        status: 403,
        headers: { 'Cache-Control': 'no-store', 'Set-Cookie': clearOauthStateCookie() },
      });
    }

    if (errorMessage === 'ACCOUNT_SOFT_DELETED') {
      if (mobileState) {
        return redirectToMobileAuthError('account_deactivated');
      }

      return new Response('This account has been deactivated.', {
        status: 403,
      });
    }

    console.error('[google_auth] registration_failed');

    if (mobileState) {
      return redirectToMobileAuthError('google_registration_failed');
    }

    return new Response('Google registration could not be completed.', {
      status: 502,
    });
  }

  if (mobileState) {
    return continueMobileAuthPost(request, createMobileAuthTicket(registeredUser));
  }

  const sessionCookie = createSessionCookie(registeredUser, scope);
  return redirectAfterGoogleAuth(request, browserDestination(browserReturnTo, registeredUser), { sessionCookie });
}

export async function GET(request: Request) {
  return handleCallback(request, new URL(request.url).searchParams);
}

export async function POST(request: Request) {
  if (!isUrlEncodedFormPost(request)) {
    return Response.json({ error: 'invalid_google_callback' }, { status: 400, headers: noStoreHeaders });
  }
  const oversized = await rejectOversizedRequest(request, 8192);
  if (oversized) return oversized;
  let params: URLSearchParams;
  try {
    const form = await request.formData();
    params = new URLSearchParams();
    for (const key of ['code', 'state', 'error', 'error_description'] as const) {
      const value = form.get(key);
      if (typeof value === 'string') params.set(key, value);
    }
  } catch {
    return Response.json({ error: 'invalid_google_callback' }, { status: 400, headers: noStoreHeaders });
  }
  return handleCallback(request, params);
}
