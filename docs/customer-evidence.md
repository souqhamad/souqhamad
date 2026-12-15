# Customer dispute evidence

## Scope and compatibility

Customers can report a listing or a conversation. Each new report creates an evidence case in the same PostgreSQL transaction. The former profile endpoint returns HTTP 410 to authorized older clients without creating a report. Staff can still review existing profile reports under the existing retention rules. The development file store does not archive production evidence.

A customer may have one open report per listing and one per conversation.
Only that customer sees the open state. Recording a review that leaves a
report open keeps the button disabled. A final decision permits a new report.

An administrative restriction applies to both participants across their
conversations. Neither may hide a thread or delete messages for themselves
or everyone while the restriction is active. Customer blocks and simply
opening a report leave the existing deletion rules in place.

For a listing report the first case captures the listing, advertiser, original
images and approved video. Reports on the same material and advertiser version
reference that immutable capture. Each submission retains its own statement,
decision and retention deadline. The operational report keeps its reporter link
for duplicate prevention and access checks. The listing evidence, letter and
export exclude reporter profiles, private threads and financial records.
Free text can still contain personal information supplied by its author.

The queue groups listing reports before pagination. A reviewer can decide one
submission or explicitly select the open submissions about that version. Changes
to that group require a fresh review. The count alone triggers no action.

Conversation cases remain independent. Capture covers only the two participants,
their available text and contact shares in that thread and the listing reference.
Later messages and changes to the listing are not added. Deleted content that
predates capture cannot be reconstructed.

Existing reports are backfilled from surviving data during the additive
migration. Their opening event is marked `legacy`; these snapshots must not be
represented as the original state at the historical report time.

### Participant status at capture

New listing and conversation reports retain the account creation time,
account state and contact verification status and date for the advertiser or both conversation participants. The
server checks the current contact using the same verifier as the phone gate.
The insert transaction passes only the outcome and the participant row version
to the trigger. A missing or stale proof for an otherwise verified record gives
an unknown result. No phone keys or verification digests go into the snapshot.
The migration does not rewrite older snapshots, events or hashes. Apply it
before deploying the server that supplies the transaction-local results.

### Official requests

From the report details, open **فتح ملف الأدلة والخطاب**. The platform
owner or an administrator must independently authenticate the request,
record the authority, reference and purpose and select the requested
sections of the Arabic letter. The letter includes the report and any
other available statements for the same listing version. Review free
text and media for personal information before any disclosure.

Staff can request surviving conversations between the same pair up to the
first recorded restriction or, without one, the time of the report. Access is
audited. Only explicitly selected conversations may accompany the letter,
up to 20 per request. They do not change the saved evidence or the download.

The existing report PATCH prepares a consistent record across all pages and
records preparation in the case timeline and admin audit. A preparation record
does not certify printing, delivery or receipt. No email is sent. Record any
actual disclosure separately with its date, purpose, method and scope. Support
email coordinates requests and is not an automatic destination for evidence.

The printable letter carries the platform logo and repeated watermark. It
excludes technical payloads and digests. A separate audited action prepares
a ZIP on demand with case.json, manifest.json and verified archived media.
Snapshot digests refer to stored originals. The manifest checks the bytes of
the exported files. The ZIP excludes storage credentials and unrelated records.
The browser loads images through authenticated, checksum-verified reads.
An incomplete archive blocks preparation when media are requested. A hold
permits authorized review. Disposal in progress or completed blocks preparation.

## Deployment order

1. Take and validate a database backup. Test the migration against a staging copy.
2. Create a separate **private** R2 bucket. Disable public bucket URLs and public
   custom domains. Grant the server identity read/write/delete access to it.
3. Set `SMARTSTORE_EVIDENCE_STORAGE_BUCKET` to that bucket name. It must differ
   from `SMARTSTORE_OBJECT_STORAGE_BUCKET`. Existing endpoint, region and server
   credentials are reused. Never publish either storage credential to clients.
4. Run `pnpm db:deploy`, then deploy the application and generated Prisma client.
   Do not substitute `db:push`: SQL capture/guard triggers are part of the migration.
5. Create a synthetic report, verify every private asset reaches `stored`, test
   protected deletion, and inspect evidence through authenticated admin access.
6. Apply the approved retention/privacy policy to customer notices before launch.

No production database or cloud bucket is modified by local verification.
Once this migration is active, older app versions also encounter database guards;
do not remove the tables or triggers to roll back application code. Stage and
review rollback compatibility before production deployment.

## Durability and deletion

Snapshot and image-copy jobs are committed together with the report. A short,
transaction-scoped advisory lock per listing/user coordinates capture and relevant writes;
unrelated listings are not globally serialized. Network IO never runs while that lock is held. Assess contention under the site's
expected write workload in staging. Original snapshots are immutable. Case events track
report status changes, evidence access and retention actions. The new capture
rules do not subscribe to ongoing customer activity. DB guards cover direct/bulk/admin deletes,
not just buttons. Database owners can override database protections and must have
separately controlled access.

Media jobs run after the response, recover on opening evidence, and can be retried
by a moderator. Pending/failed jobs keep original image records and storage
objects protected. Each copy is read back and SHA-256 verified before being marked
stored. Untrusted arbitrary remote image URLs are not fetched; failure is explicit
and never represented as a complete archive. Monitor pending/failed cases and
the `[evidence]` logs, including after redeploys.

Deleting an account with protected evidence disables it rather than cascading
through its records, hides its listings, closes its conversations and removes
its web/native push registrations. Administrative permanent deletion of protected entities
returns 409. Listing edits and message deletion still operate, while case copies
and event history preserve evidence. Routine destructive maintenance remains
disabled in production.

The [standard retention period](database-production.md#data-retention) is
30 days after closure. Authorized administrators may extend it in 30-day
increments or place and release an explicit hold with a reason. Ordinary
cleanup protects undisposed cases even after the deadline. The platform
owner's separate disposal action requires a reason and exact confirmation.
The owner must wait for closure, expiry, release of holds, complete media
capture, resolution of linked active cases and settlement of outstanding fees.
Deleting a closed report also requires completed disposal of any attached case
and expiry of the report retention period. A shared capture must outlive every dependent case. Dispose of eligible dependent cases first. The same listing protections apply
to individual permanent removal and bulk maintenance.
Account deletion does not trigger evidence disposal.
Files are deleted first, then the snapshot, asset metadata and event payloads are
erased transactionally. Partial storage failure remains `disposing` and can be
resumed. A content-free disposal marker remains. Existing originals are not
implicitly erased by evidence disposal.

Backup expiry and disposal-marker reconciliation during restore are operational
requirements: application deletion cannot erase historic database/R2 backups.
Keep independent disposal records and reconcile restored data before serving it.

## Conversation and video retention

The existing hourly cleanup job retries incomplete evidence copies. One hide
only removes the thread from that participant's inbox. After both participants
hide it, 30 elapsed days must pass from the later hide before automatic removal.
A new sent message or shared contact clears the markers and cancels removal.
The job takes the same participant and listing locks as delivery and checks
again before deletion. It skips restricted or closed threads, attached user
reports, protected evidence, active archives, disabled accounts, recent or
open listing reports and unsettled fees. A listing cannot be automatically
purged while any thread remains. Report and evidence disposal stays manual.

Approved videos use private evidence copies with checksum verification. A
retired source remains protected until its outstanding copies are stored.
Only the video approved at capture time is included in a new listing version.
Previously deleted media cannot be reconstructed.

## Verification

`SMARTSTORE_DB_INTEGRATION=1 DATABASE_URL=<isolated-test-db> pnpm test tests/evidence-db-integration.test.ts`

Use a dedicated disposable database; integration fixtures deliberately clean up
their own synthetic cases. The migration requires PostgreSQL's SHA-256 function.
