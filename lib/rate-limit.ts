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

async function checkDatabaseRateLimit(input: Required<RateLimitInput>) {
  const { prisma } = await import('./db/prisma');
  // Use one database clock across replicas. A saturated bucket returns no claim,
  // even when concurrent requests arrive before the first insert commits.
  const [result] = await prisma.$queryRaw<{ retry: number }[]>`
    WITH timing AS (
      SELECT statement_timestamp() AT TIME ZONE 'UTC' AS instant,
             ${input.windowMs}::double precision * INTERVAL '1 millisecond' AS width
    ), bounds AS (
      SELECT instant, date_bin(width, instant, TIMESTAMP 'epoch') + width AS deadline FROM timing
    ), claim AS (
      INSERT INTO "RateLimitBucket" AS bucket ("expiresAt", "key", "count")
      SELECT deadline, ${getBucketKey(input)}, 1 FROM bounds
      ON CONFLICT ("expiresAt", "key") DO UPDATE SET "count" = bucket."count" + 1
      WHERE bucket."count" < ${input.maxRequests}
      RETURNING 1
    )
    SELECT CASE WHEN EXISTS (SELECT 1 FROM claim) THEN 0
                ELSE GREATEST(1, CEIL(EXTRACT(EPOCH FROM deadline - instant))::integer)
           END AS retry FROM bounds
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
  if (requireDistributed) return checkDatabaseRateLimit(normalizedInput);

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
