# سوق حمد Database Production

سوق حمد is standardized on PostgreSQL with Prisma.

## Recommended Providers

- Supabase: best when the project also needs hosted image storage and dashboard tools.
- Neon: best when the project needs lightweight hosted PostgreSQL with Vercel-friendly branching.

## Environment Variables

```env
DATABASE_URL=postgresql://USER:PASSWORD@HOST:PORT/DATABASE?schema=public
NEXT_PUBLIC_APP_URL=https://www.smartstore-ai.com
SMARTSTORE_MAX_LISTINGS_PER_SELLER=100
SMARTSTORE_DEEPSEEK_MAX_CONCURRENT_REQUESTS=100
SMARTSTORE_DEEPSEEK_MAX_QUEUED_REQUESTS=2000
SMARTSTORE_DEEPSEEK_QUEUE_TIMEOUT_MS=60000
SMARTSTORE_OBJECT_STORAGE_TIMEOUT_MS=30000
```

Keep this value server-side only.
`SMARTSTORE_MAX_LISTINGS_PER_SELLER` controls saved non-deleted listings per
seller account. It defaults to `100` when unset. Any positive integer configured
in Render is used as the active limit; this does not limit the total platform
listings across all sellers. Keep this variable managed in the Render dashboard
so production can raise or lower the limit without a code change.

The DeepSeek concurrency defaults above were validated with real staged load
tests up to 500 concurrent chat users. `SMARTSTORE_DEEPSEEK_MAX_CONCURRENT_REQUESTS`
caps active provider calls, `SMARTSTORE_DEEPSEEK_MAX_QUEUED_REQUESTS` prevents
unbounded in-memory queue growth, and `SMARTSTORE_DEEPSEEK_QUEUE_TIMEOUT_MS`
keeps overloaded requests from hanging indefinitely.

## Local And Production Commands

```bash
docker compose up -d postgres
pnpm db:generate
pnpm db:migrate
pnpm db:deploy
pnpm db:push
pnpm db:studio
```

Use `pnpm db:migrate` for development migrations and `pnpm db:deploy` in production deployment pipelines. Use `pnpm db:push` for quick local schema syncing when you do not need a migration file yet.

## Core Tables

The Prisma schema includes:

- `User`
- `Listing`
- `ListingImage`
- `Conversation`
- `ConversationMessage`
- `Favorite`
- `Report`
- `Commission`
- `AdminAuditLog`
- `PushSubscription`

## Runtime Store

The app supports two marketplace stores:

- `SMARTSTORE_MARKETPLACE_STORE=file`: local development fallback.
- `SMARTSTORE_MARKETPLACE_STORE=database`: production PostgreSQL through Prisma.

When the database store is enabled, listings, images, conversations, messages, favorites, reports, moderation queues, commissions, and admin commission actions run through Prisma. Keep the file store only as a development fallback.

## Production Notes

- Use hosted object storage for listing images before public launch; database `data:` image URLs are only a development fallback.
- Run `pnpm db:deploy` during deployment after setting `DATABASE_URL`.
- Set `SMARTSTORE_MARKETPLACE_STORE=database` in production.
- Keep `SMARTSTORE_ADMIN_EMAILS` restricted to trusted admin account emails.
- Owner maintenance uses signed previews, explicit confirmations and server-side
  owner authorization. The retired `SMARTSTORE_ENABLE_ADMIN_MAINTENANCE_CLEANUP`
  variable no longer enables or disables it. Ordinary cleanup retains its
  eligibility/evidence guards; the separately confirmed full market reset is
  described in [owner-market-reset.ar.md](owner-market-reset.ar.md).
- Configure `APPLE_NATIVE_CLIENT_ID` (the iOS bundle identifier),
  `APPLE_TEAM_ID`, `APPLE_KEY_ID`, and `APPLE_PRIVATE_KEY` for native Apple
  sign-in. `APPLE_CLIENT_ID` is the separate web Services ID when web Apple
  sign-in is enabled.

### Data retention

The standard period is 30 elapsed days (720 hours). The public constant
`retentionDays` in `lib/platform/policies.ts` supplies the server calculations
and the mobile catalog. Run the mobile catalog sync after policy changes.
If set, `SMARTSTORE_ACCOUNT_RETENTION_DAYS` must be `30`. A conflicting value
blocks phone verification and new account retention calculations. Leaving the
setting empty uses the approved default. The SMS and phone enforcement flags
are independent.

| Record | Start of the period |
| --- | --- |
| Superseded phone proof | Successful verification of the replacement number. The proof for an active number has no retirement deadline. |
| Archived account | Self-deletion or administrative disablement when archived. Repeating the operation preserves the deadline. |
| Evidence | Closure of the report. Reopening clears the closure deadline. Each explicit extension adds 30 days. |
| Closed reports and deleted listings | Last update, subject to the existing evidence, archive, conversation and payment checks. |
| Search state, completed requests and view receipts | Last update for search state and completed requests, creation for individual view receipts. |
| Visitor details | After 30 days and the end of the corresponding Riyadh day. Daily totals are kept. |
| Conversations hidden by both parties | The later hide. A new message clears both markers and cancels removal. |
| Media and notification metadata | Completion of cleanup, or delivery job completion. Upload receipts must also be past transfer expiry for the full period. Legacy pending videos are retired after the retention period and cleaned through the normal media cleanup path. |
| On-device Hamad history | Last update, checked on read. |

The deadline makes a record eligible for its existing cleanup or manual
review. It does not schedule a blanket deletion. Active cases, documented
extensions and protected records can outlast this period. See
[evidence handling](customer-evidence.md) for the separate owner action.
The migration `20261213000000_unified_retention` updates both evidence
triggers without rewriting stored deadlines or deleting existing records.

The existing authenticated hourly image worker also handles database cleanup.
Each pass processes at most 500 rows per operational table, 20 conversations,
10 unreferenced deleted listings and 10 retired phone proofs. Pending requests,
failed deliveries, active phone proofs and daily visit totals are excluded.
Deleted listings with any conversation, report, commission, saved customer
link, video, active upload or protected evidence stay in place. Image deletion
uses the existing recovery-aware queue. Account, report, evidence, financial
and staff audit records have no automatic disposal path in this job.

The administrative overview totals the past 24 hours of scheduled cleanup.
Only nonempty or incomplete passes create audit entries. These contain counts
and a completion flag, without participant identifiers or message content.
An empty window alone does not confirm worker health. An existing eligible
backlog starts processing on the first scheduled call after deployment.

OTP validity, change eligibility, signed URLs and rate limits have separate
clocks. Externally managed backups have their own provider settings.

### Apple authorization and account deletion

Apply migration `20261102000000_store_apple_authorization_tokens` before deploying
the updated server. Successful Apple code exchange stores the revocable refresh
token (or access token fallback) in `User.appleAuthorizationTokens`, encrypted
with AES-256-GCM and bound to the account, Apple client and Apple subject. Public
profile/session responses and owner database inspection do not expose it.

`AUTH_SECRET` also derives the encryption key for these grants. Keep it stable
across server instances and deployments. Rotating it requires a separate grant
re-encryption plan; it must not be changed as a routine deployment step.

The existing account DELETE route revokes all stored Apple grants at Apple's
`/auth/revoke` endpoint before deleting or disabling the account. Failure returns
503 and preserves account data for retry. A concurrent fresh authorization
returns 409 instead of deleting it under an older snapshot. An older Apple
account without a saved grant must sign in with Apple again before deletion;
the previous implementation did not retain a token that could be recovered.
Existing financial/evidence retention rules still apply after revocation.

See Apple's [revocation endpoint](https://developer.apple.com/documentation/signinwithapplerestapi/revoke-tokens)
and [account deletion guidance](https://developer.apple.com/help/app-review/guideline-reference/5-1-1-account-deletion/).

## Listing Image Storage

For production, use hosted S3-compatible image storage such as Cloudflare R2:

```env
SMARTSTORE_IMAGE_STORAGE=s3
SMARTSTORE_OBJECT_STORAGE_ENDPOINT=https://ACCOUNT_ID.r2.cloudflarestorage.com
SMARTSTORE_OBJECT_STORAGE_BUCKET=smartstore-listings
SMARTSTORE_OBJECT_STORAGE_ACCESS_KEY_ID=...
SMARTSTORE_OBJECT_STORAGE_SECRET_ACCESS_KEY=...
SMARTSTORE_OBJECT_STORAGE_REGION=auto
SMARTSTORE_OBJECT_STORAGE_PUBLIC_URL=https://PUBLIC_BUCKET_OR_CDN_DOMAIN
SMARTSTORE_OBJECT_STORAGE_TIMEOUT_MS=30000
SMARTSTORE_MAX_IMAGES_PER_LISTING=8
```

Keep object storage access keys in the Render production secret file.
`SMARTSTORE_OBJECT_STORAGE_TIMEOUT_MS` caps S3-compatible upload and delete
requests so a stalled image provider cannot hold the request open indefinitely.
`SMARTSTORE_MAX_IMAGES_PER_LISTING` defaults to `8` when unset. Production can
lower this value, but the application caps it at `8` to protect storage,
bandwidth, and listing page work.

## Manual Commission Payment Methods

The seller commissions page can show manual payment instructions for Al Rajhi,
SNB, and STC Pay. Add only the methods you want to display; any empty method is
hidden automatically.

```env
SMARTSTORE_COMMISSION_ALRAJHI_ACCOUNT_NAME=سوق حمد
SMARTSTORE_COMMISSION_ALRAJHI_ACCOUNT_NUMBER=...
SMARTSTORE_COMMISSION_ALRAJHI_IBAN=SA...

SMARTSTORE_COMMISSION_SNB_ACCOUNT_NAME=سوق حمد
SMARTSTORE_COMMISSION_SNB_ACCOUNT_NUMBER=...
SMARTSTORE_COMMISSION_SNB_IBAN=SA...

SMARTSTORE_COMMISSION_STC_PAY_NAME=سوق حمد
SMARTSTORE_COMMISSION_STC_PAY_ACCOUNT=...
```

`SMARTSTORE_COMMISSION_STC_PAY_ACCOUNT` holds the STC Pay account number and is
shown to sellers as "رقم الحساب". `SMARTSTORE_COMMISSION_STC_PAY_NUMBER` is
accepted as a legacy alias when `..._ACCOUNT` is not set. Set only one of them
in production; the account key takes priority when both are present.

Keep these values in the Render production secret file. Deploy the updated
service configuration to apply a change to payment recipients.

`SMARTSTORE_OBJECT_STORAGE_PUBLIC_URL` must be a public bucket URL or CDN URL that can serve uploaded listing images in the browser. If `SMARTSTORE_IMAGE_STORAGE` is empty, the app keeps the local development fallback.

## Phone verification rate limits

Apply the additive `20261212020000_phone_rate_limits` migration with the existing
Prisma deployment workflow before enabling verification. All server instances
use the existing PostgreSQL database for OTP counters, even when Redis is
configured for other features. No new service or credentials are needed for
these limits. Keep both OTP switches off until the server and migration are ready.

Before calling Authentica, the server enforces independent limits using the
PostgreSQL clock. Hourly windows reset on the hour. Daily send limits reset
at midnight in Riyadh (21:00 UTC) and apply across first verification and
number changes. They use the existing table and cleanup worker.

| Scope | Sends/hour | Sends/day | Verification attempts/hour |
| --- | ---: | ---: | ---: |
| Account | 3 | 5 | 12 |
| Normalized destination | 3 | 5 | 10 |
| Trusted IP | 30 | — | 90 |
| Service total | 200 | — | 600 |

Send counters and the challenge reservation share a transaction. If a limit
is full, all increments for that request roll back. A 429 includes the longest
applicable wait in `Retry-After` seconds. A busy destination or a provider
failure can still count as an attempt. Use Authentica for actual SMS usage.
Exhausting the send allowance does not invalidate an outstanding code.
If PostgreSQL cannot enforce the limits the server returns 503.

### OTP client address

Choose one trusted source for both send and verification. Inspect the effective
settings, including overrides in the Render secret file.

- If every route into the service enforces a trusted `CF-Connecting-IP`, set
  `SMARTSTORE_OTP_TRUST_CLOUDFLARE_IP=true` and leave
  `SMARTSTORE_OTP_TRUSTED_PROXY_HOPS` unset. Verify that untrusted callers
  cannot reach the origin directly or via the private network, and that
  internal proxies or Workers cannot pass arbitrary client-supplied values.
  [Render private traffic can bypass Cloudflare](https://render.com/articles/host-pocketbase-on-render).
- For fixed proxy chains, leave Cloudflare trust off and set
  `SMARTSTORE_OTP_TRUSTED_PROXY_HOPS` to the verified position of the client
  address counted from the right of `X-Forwarded-For`. Confirm that trusted
  proxies append or replace the expected entries on every path.
- When neither source is verified, leave both settings at their defaults.
  Missing, invalid or conflicting sources use the shared conservative 30/90
  IP allowance. The presence of a header alone never enables trust.

Validate with separate networks on matching staging ingress before enabling a
source. Check that calls from the same address share a counter and distinct
addresses do not. Do not log phone numbers, IPs, codes or raw headers.

## Shared Chat Rate Limiting

For multi-instance production deployments, add Upstash Redis REST credentials:

```env
SMARTSTORE_RATE_LIMIT_BACKEND=redis
SMARTSTORE_RATE_LIMIT_REDIS_TIMEOUT_MS=2000
UPSTASH_REDIS_REST_URL=...
UPSTASH_REDIS_REST_TOKEN=...
```

Without Redis credentials, the app still rate-limits chat requests in memory, which is acceptable for local development and single-instance testing.
`SMARTSTORE_RATE_LIMIT_REDIS_TIMEOUT_MS` keeps Redis failures from delaying
customer requests for longer than the configured guardrail.

One participant hiding a conversation never removes the other participant's
history. See [conversation retention](customer-evidence.md#conversation-and-video-retention)
for the two-party retention period, cancellation and protection checks.
