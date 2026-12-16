# Database Search and Human Review

## Search Contract

- Public listing searches use `listPublicMarketplaceListings`.
- Only published listing titles are searched. All literal query terms must match
  after Arabic spelling, digit and whitespace normalization. No synonym lists,
  model calls, description search or inferred categories run in this path.
- Explicit category, city, price, condition, year and mileage constraints are
  applied before pagination. The database determines result ordering.
- Comparison, price estimation and their calculations are separate services and
  have not been replaced by title search.

## Decision Authority

- There is no standalone administrator queue for pending listings or videos.
  The report inbox is the moderation workflow for reported listings and
  conversations; listing decisions are taken from the associated report.
- Notifications come from open listing and conversation reports with retained
  evidence. Acknowledgement is shared across administrators and leaves the
  report open until an administrator acts on it.
- Authentication, ownership, blocked conversations and file validation remain
  enforced.
- Seller writes check the previously read status and compliance value, so a
  concurrent administrative decision cannot be overwritten by a stale write.
- Each photo must pass technical validation before attachment. Published video
  media remains available for the existing listing preview and removal actions;
  it is not submitted to an administrator review queue.
- Hamad answers platform questions. It cannot change listing status or send a message on a customer’s behalf.

## Verification Boundaries

Tests cover literal search, explicit filters, pagination, report decisions,
shared report acknowledgements and concurrent seller edits. Browser tests cover
the report inbox and notifications on desktop and mobile layouts.

No production database, live model accuracy, external image storage or AWS
deployment was verified by these checks. Database integration tests still require
a separate configured test database; a local PostgreSQL run does not verify RDS
configuration, production data or cloud network access.
