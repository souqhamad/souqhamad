# Admin Workspace

The administration shell adapts TailAdmin's sidebar/header and chart composition
to the existing marketplace theme, RTL layout and role checks. Attribution is in
`docs/licenses/tailadmin.txt`. The standalone template remains separate. Its demo
authentication, routing, providers and sample data are not part of the app.

## Compatibility

- All existing `/admin` pages and mutation endpoints remain in place.
- Existing page-level access checks and server authorization remain authoritative.
- Moderators retain listing/report access; the new financial and workspace
  overview is restricted to the existing admin/owner roles.
- The default response of `GET /api/admin/overview` is unchanged.
- `GET /api/admin/overview?view=workspace&month=YYYY-MM` adds a read-only view
  using existing tables. It is protected by the same verified admin check.
- No Prisma schema changes, migrations, additional tables, background jobs,
  production data changes or remote deployment are required by this change.

## Data Semantics

Daily activity charts use `SiteVisitDaily`, with application activity (iOS and
Android) selected by default and website traffic selectable separately. Daily
unique devices are unique per day, not unique across the selected month.
Rolling application activity for today, seven days and thirty days counts
distinct anonymous installation identifiers across the entire period in
`SiteVisitUnique`, including guests and signed-in customers. The platform
breakdown is explicit; these values are neither online presence nor downloads.
The existing authenticated-account metric is labeled as its actual fourteen-day
window. Missing days are not invented or interpolated.
Listing, commission and evidence totals describe current retained records,
not historical snapshots. Decimal commission amounts are serialized as strings.

The selected month applies to visit charts and calendar dates, not current
status totals. Month boundaries and displayed dates use Asia/Riyadh.

The read-only calendar displays evidence-retention review dates and expiration
of the current enabled site message. It returns at most 100 evidence dates per
month and explicitly indicates additional records. A review date never overrides
legal holds, evidence-retention checks, or disposal permissions. Calendar links
open the existing management sections without performing an action.

The follow-up summary derives counts from current records when the overview is
loaded or refreshed. It does not send email/push, acknowledge notifications,
create tasks, schedule reminders, or persist anything in browser storage.

## Verification

Unit tests: `tests/admin-workspace.test.ts` covers date boundaries, bounded
queries, empty states, read-only integration and authorization. Existing
overview, admin, moderation and route-access tests remain applicable.

Browser tests: `e2e/admin-workspace.spec.ts` uses mocked API responses and signed
test sessions, with 360/768/1024/1440 widths, charts, calendar, scrolling,
drawer keyboard behavior, shared theme, moderator visibility and retry states.
`e2e/customer-evidence.spec.ts` checks the existing evidence workflow within
the new shell. These do not constitute live production database verification.

## Page Presentation

The overview no longer repeats the sidebar navigation or logo header. Existing
administrative pages use a shared heading and consistent record/filter layouts.
Report details link to a separate evidence view within the moderation route.
The evidence view and printable Arabic letter show available, labelled fields.
Technical records are available only through the separate scoped case download
for authorized staff. Presentation components preserve stored evidence.

Presentation checks are deliberately scoped: `tests/admin-record-details.test.ts`
and `e2e/admin-page-presentation.spec.ts`, plus the existing evidence browser
checks and selected administrative source-contract tests. No full test suite or
live production database test is needed to inspect the display-only changes.

## Interactive Records And Notifications

Listings and users now use compact desktop tables and mobile record lists. The
existing edit forms and mutation handlers render inside a shared accessible
preview. Previous/next navigation uses the loaded result set, and closing or
switching a dirty record requires confirmation. Drafts remain in page state;
they are not shared or persisted between sessions. Destructive confirmations
and protected-owner conditions remain unchanged.

Successful list refreshes rebase user drafts against the latest server fields;
same-field conflicts require an explicit choice before saving. A listing preview
from a later result page remains open during a first-page refresh and is verified
through the existing exact-listing read. Failed verification keeps its draft and
offers a retry before writes; a confirmed missing listing closes the preview.

Listing-report `reject_listing` and `delete_listing` actions use the existing
report PATCH endpoint. The report's open-state claim, listing change, evidence
events and both audit entries commit in one PostgreSQL transaction. A losing
decision cannot change the listing. Legacy `review` and `dismiss` remain valid.
Administrative user audits read their previous values under the User row lock.
Commission write outages return a temporary failure, not a missing-record result.
The overview refresh button reloads headline/activity counters and workspace data
while retaining the selected month and chart source.

All moderation mutations ignore completions from a previous focused record and
report lost network responses as an uncertain outcome. Conversation-report
conflicts refresh the current state instead of claiming the report remains open.
Commission decisions and the singleton site message serialize their audit
baseline with their write. Commission amount edits and deletion use the same
evidence-lock order, preserving paid/waived decisions and evidence protection.
The site-message form freezes fields during loading/saving, retains an unsaved
draft on manual refresh, and adopts the persisted PATCH result after a save.

Regression coverage includes `admin-report-integrity.spec.ts`,
`admin-draft-continuity.spec.ts`, the workspace browser tests, and the isolated
PostgreSQL moderation/account audit tests. Controlled browser responses remain
separate evidence from actual local PostgreSQL transactions.

The existing listing GET route accepts an optional exact `sellerId` filter.
The existing moderation GET route accepts optional `reportId`/`sourceType`
filters for direct report navigation. Default pagination and queries remain.

The header report inbox reads existing open listing/conversation reports joined
to their evidence cases. `GET /api/admin/moderation?view=notifications` is bounded
and staff-authorized. `PATCH /api/admin/moderation` with `notification_viewed`
records the first viewer in the existing `EvidenceEvent` ledger under an
advisory transaction lock. It never changes report resolution, evidence snapshots,
retention, or disposal state. Other staff share that acknowledgement. In-process
realtime invalidation and a visible-tab 30-second refresh reconcile the inbox
across instances; opening the menu also refreshes it. A failed acknowledgement
keeps the item available for retry. File-mode previews explicitly cannot persist
these notifications and display an error, not fabricated inbox data.

No new tables, migrations, dependencies or administrative URL paths are added.
Administrative tasks/reminders are not implemented. Status distributions use
existing grouped counts; visit chart modes use only recorded daily rows. Loaded
user/contact counts are not presented as platform-wide totals.

Focused verification additionally covers `tests/admin-report-notifications.test.ts`
and the preview/inbox/browser cases in `e2e/admin-page-presentation.spec.ts`.
Browser fixtures and injected database doubles are isolated from production;
they do not verify a live PostgreSQL connection or deployment.
