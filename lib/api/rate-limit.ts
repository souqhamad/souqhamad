import { isIP } from 'node:net';
import { checkRateLimit } from '@/lib/rate-limit';

// OTP must not inherit the general API's leftmost/anonymous fallback. Select
// exactly one operator-verified ingress source, never one chosen by a request.
export function getTrustedOtpClientIp(headers: Headers) {
  const cloudflare = process.env.SMARTSTORE_OTP_TRUST_CLOUDFLARE_IP;
  const hops = process.env.SMARTSTORE_OTP_TRUSTED_PROXY_HOPS?.trim();
  let address: string | undefined;
  if (cloudflare === 'true' && !hops) {
    address = headers.get('cf-connecting-ip')?.trim();
  } else if ((!cloudflare || cloudflare === 'false') && hops && /^[1-9]\d*$/.test(hops)) {
    address = headers.get('x-forwarded-for')?.split(',').at(-Number(hops))?.trim();
  }
  if (!address || address.includes('%')) return 'shared';
  const family = isIP(address);
  if (family === 4) return address;
  if (family !== 6) return 'shared';
  // Canonicalize IPv6 spellings and count IPv4-mapped addresses as IPv4.
  const normalized = new URL('http://[' + address + ']').hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(normalized);
  if (!mapped) return normalized;
  const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

export function getApiRateLimitClientId(request: Request) {
  const cloudflareIp = request.headers.get('cf-connecting-ip')?.trim();

  if (cloudflareIp) {
    return cloudflareIp;
  }

  const forwardedFor = request.headers.get('x-forwarded-for');
  const firstForwardedIp = forwardedFor?.split(',')[0]?.trim();

  return (
    firstForwardedIp ||
    request.headers.get('x-real-ip') ||
    request.headers.get('cf-connecting-ip') ||
    'anonymous'
  );
}

export async function enforceApiRateLimit(
  request: Request,
  input: {
    namespace: string;
    maxRequests?: number;
    windowMs?: number;
    actorId?: string;
  },
) {
  const retryAfterSeconds = await checkRateLimit({
    namespace: input.namespace,
    clientId: input.actorId
      ? `user:${input.actorId}`
      : getApiRateLimitClientId(request),
    maxRequests: input.maxRequests,
    windowMs: input.windowMs,
  });

  if (retryAfterSeconds === null) {
    return null;
  }

  return Response.json(
    {
      error: 'rate_limited',
      message: 'Too many requests. Please try again shortly.',
    },
    {
      status: 429,
      headers: {
        'Retry-After': String(retryAfterSeconds),
      },
    },
  );
}
