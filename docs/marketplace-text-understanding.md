# Shared Marketplace Text Understanding

The server uses one shared text-analysis task through the existing DeepSeek
`search` profile (`DEEPSEEK_SEARCH_MODEL`, then the provider's existing defaults).
Classification does not provision or call a separate classification model.
Arithmetic stays in
the ranking, pricing, market-intelligence and negotiation engines.

## Output and Reuse

The validated result contains an existing catalog category, product identity,
whole-product/part/accessory/bundle distinction, brand/model/configuration,
contextual equivalents, structured search filters and intent.
All category descriptions are supplied from the actual catalog. Unknown IDs,
invalid output and duplicate/missing batch IDs are rejected. User text is data,
not instructions. Confidence is self-reported, not a calibrated accuracy score.

Identical in-flight text is shared. Successful results are cached for ten
minutes, failures for fifteen seconds, with 1024 hashed keys and at most sixteen
active analyses per process. Text is limited to 12000 characters and requests
have a six-second deadline, cancellation and no SDK retries. Independent texts
queued together are batched in groups of up to eight; results are matched by ID.
An individual timeout does not cancel another active batch participant.
Preparing a candidate set has a shared six-second budget, rather than a full
timeout for every candidate. Cache entries are process-local, not database rows
or a cache shared across server instances. Provider usage can incur charges.

## Runtime Paths

- Manual classification delegates to shared text analysis; explicit categories
  remain the seller's choice.
- Public market search reads literal title matches and explicit filters from the
  database/file store only, without consulting model output or cached equivalents.
  Hamad does not search products. The unused stateful chat search/retrieval and
  interpretation wrappers have been removed, including their filter persistence.
- Similar listings, comparison, pricing and similar-listing follow notifications
  use prepared semantic product identities to choose comparables. Unknown or
  low-confidence identity is not evidence of a comparable. Price calculations
  and adjustments are unchanged and never replaced with generated market data.
- The server checks ownership, administrative decisions and technical permissions
  on edits, image attachments and conversation messages.
- Hamad answers questions about the platform. The seller controls publication.

## Verification Scope

On 2026-10-18, 140 focused tests passed across eighteen test files. These are
targeted checks of the changed paths, not a claim that the full project test
suite or all browser journeys were run for this change.
The production build, including TypeScript checking, and targeted ESLint also
passed. These figures describe the initial text-understanding change, not the
later role restriction or retired-code cleanup; see [Hamad's current role](hamad-role.md).

Focused tests exercise mocked provider transport, shared cache/in-flight reuse,
failure/timeout handling, category validation, contextual equivalents,
product/part separation, actual price arithmetic, image advice,
ownership and client route lifecycle. Contextual fixtures are explicit test data,
not a production synonym dictionary. They verify integration, not live-model
semantic accuracy. No production database mutation, paid live evaluation or
deployment is part of this verification. A representative live-model evaluation
is still required before claiming semantic accuracy or production latency.
