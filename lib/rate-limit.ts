import type { Prisma } from '@prisma/client';
import { fetchWithTimeout } from './api/fetch-timeout';

const memoryBuckets = new Map<string, { count: number; resetAt: number }>();
const maxMemoryBuckets = 10_000;

type RateLimitInput = {
  namespace: string;
  clientId: string;
  maxRequests?: number;
  windowMs?: number;
};

function getRedisConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();

  return url && token ? { url: url.replace(/\/$/, ''), token } : null;
}

function getBucketKey(input: RateLimitInput) {
  return `${input.namespace}:${input.clientId}`;
}

function getRedisTimeoutMs() {
  const rawValue = process.env.SMARTSTORE_RATE_LIMIT_REDIS_TIMEOUT_MS?.trim();
  const parsedValue = rawValue ? Number.parseInt(rawValue, 10) : 2_000;

  if (!Number.isFinite(parsedValue)) {
    return 2_000;
  }

  return Math.min(Math.max(parsedValue, 250), 5_000);
}

function pruneExpiredMemoryBuckets(now: number) {
  for (const [bucketClientId, bucket] of memoryBuckets) {
    if (bucket.resetAt <= now) {
      memoryBuckets.delete(bucketClientId);
    }
  }
}

function enforceMemoryBucketLimit() {
  if (memoryBuckets.size <= maxMemoryBuckets) {
    return;
  }

  const excess = memoryBuckets.size - maxMemoryBuckets;
  const oldestBuckets = [...memoryBuckets.entries()]
    .sort(([, left], [, right]) => left.resetAt - right.resetAt)
    .slice(0, excess);

  for (const [bucketKey] of oldestBuckets) {
    memoryBuckets.delete(bucketKey);
  }
}

function checkMemoryRateLimit(input: Required<RateLimitInput>) {
  const now = Date.now();
  const bucketKey = getBucketKey(input);

  pruneExpiredMemoryBuckets(now);

  const bucket = memoryBuckets.get(bucketKey);

  if (!bucket || bucket.resetAt <= now) {
    memoryBuckets.set(bucketKey, {
      count: 1,
      resetAt: now + input.windowMs,
    });
    enforceMemoryBucketLimit();

    return null;
  }

  if (bucket.count >= input.maxRequests) {
    return Math.ceil((bucket.resetAt - now) / 1000);
  }

  bucket.count += 1;
  return null;
}

async function checkRedisRateLimit(input: Required<RateLimitInput>) {
  const config = getRedisConfig();

  if (!config) {
    return null;
  }

  const windowSeconds = Math.ceil(input.windowMs / 1000);
  const windowId = Math.floor(Date.now() / input.windowMs);
  const key = `rate-limit:${input.namespace}:${input.clientId}:${windowId}`;
  const response = await fetchWithTimeout(
    `${config.url}/pipeline`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        ['INCR', key],
        ['EXPIRE', key, windowSeconds + 5],
      ]),
    },
    getRedisTimeoutMs(),
  );

  if (!response.ok) {
    throw new Error(`Redis rate limit failed with ${response.status}.`);
  }

  const results = (await response.json()) as Array<{ result?: unknown }>;
  const count = Number(results[0]?.result);
  if (!Number.isSafeInteger(count) || count < 1 || results[1]?.result !== 1) throw new Error('Invalid limiter response');

  if (Number.isFinite(count) && count > input.maxRequests) {
    const nextWindowAt = (windowId + 1) * input.windowMs;

    return Math.max(1, Math.ceil((nextWindowAt - Date.now()) / 1000));
  }

  return null;
}

// Claim related counters in a stable lock order using one clock and one round
// trip. For a group, the caller rolls back its transaction on a non-null retry.
export async function checkDatabaseRateLimits(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  inputs: (Required<RateLimitInput> & { offsetMs?: number })[],
) {
  const limits = inputs.map(input => ({
    key: getBucketKey(input), cap: input.maxRequests, width: input.windowMs, shift: input.offsetMs ?? 0,
  }));
  const [result] = await db.$queryRaw<{ retry: number }[]>`
    WITH timing AS (
      SELECT statement_timestamp() AT TIME ZONE 'UTC' AS instant
    ), bounds AS (
      SELECT key, cap, instant,
             date_bin(width * INTERVAL '1 millisecond', instant,
                      TIMESTAMP 'epoch' - shift * INTERVAL '1 millisecond')
               + width * INTERVAL '1 millisecond' AS deadline
      FROM timing, jsonb_to_recordset(${JSON.stringify(limits)}::jsonb)
        AS limits(key text, cap integer, width integer, shift integer)
    ), claim AS (
      INSERT INTO "RateLimitBucket" AS bucket ("expiresAt", "key", "count")
      SELECT deadline, key, 1 FROM bounds ORDER BY key
      ON CONFLICT ("expiresAt", "key") DO UPDATE SET "count" = bucket."count" + 1
      WHERE bucket."count" < (SELECT cap FROM bounds WHERE key = EXCLUDED."key")
      RETURNING "key"
    )
    SELECT COALESCE(MAX(GREATEST(1, CEIL(EXTRACT(EPOCH FROM deadline - instant))::integer)), 0) AS retry
    FROM bounds WHERE NOT EXISTS (SELECT 1 FROM claim WHERE claim.key = bounds.key)
  `;
  if (!result || !Number.isSafeInteger(result.retry) || result.retry < 0) {
    throw new Error('Shared limiter unavailable');
  }
  return result.retry || null;
}

export async function checkRateLimit(input: RateLimitInput, requireDistributed = false) {
  const normalizedInput: Required<RateLimitInput> = {
    namespace: input.namespace,
    clientId: input.clientId,
    maxRequests: input.maxRequests ?? 20,
    windowMs: input.windowMs ?? 60_000,
  };

  // Required shared counters must never fall back to a per-process allowance.
  if (requireDistributed) {
    const { prisma } = await import('./db/prisma');
    return checkDatabaseRateLimits(prisma, [normalizedInput]);
  }

  if (process.env.SMARTSTORE_RATE_LIMIT_BACKEND === 'redis' || getRedisConfig()) {
    try {
      const retryAfterSeconds = await checkRedisRateLimit(normalizedInput);

      if (retryAfterSeconds !== null) {
        return retryAfterSeconds;
      }
    } catch (error) {
      const errorName = error instanceof Error ? error.name : 'UnknownError';
      console.warn(
        `[rate_limit] namespace=${normalizedInput.namespace} redis_failure=${errorName}`,
      );
    }
  }

  return checkMemoryRateLimit(normalizedInput);
}

export async function checkChatRateLimit(clientId: string) {
  return checkRateLimit({
    namespace: 'chat',
    clientId,
    maxRequests: 20,
    windowMs: 60_000,
  });
}
