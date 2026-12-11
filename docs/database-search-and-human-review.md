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

- The listing review queue shows only pending listings. Administrators can
  approve or reject them. A report by itself does not change publication status.
- Notifications come from open listing and conversation reports with retained
  evidence. Acknowledgement is shared across administrators and leaves the
  report open until an administrator acts on it.
- Authentication, ownership, blocked conversations, file validation and existing
  human moderation decisions remain enforced.
- Seller writes check the previously read status and compliance value, so a
  concurrent administrative decision cannot be overwritten by a stale write.
- Each photo must pass technical validation before attachment.
- Hamad answers platform questions. It cannot change listing status or send a message on a customer’s behalf.

## Verification Boundaries

Tests cover literal search, explicit filters, pagination, human review outcomes,
shared report acknowledgements and concurrent seller edits. Browser tests cover
the pending queue and notifications on desktop and mobile layouts.

No production database, live model accuracy, external image storage or AWS
deployment was verified by these checks. Database integration tests still require
a separate configured test database; a local PostgreSQL run does not verify RDS
configuration, production data or cloud network access.
