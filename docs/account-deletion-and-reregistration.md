# Account Deletion And Re-registration

- Google browser/native sign-in and Apple sign-in share `lib/auth/registration.ts`.
- Self-deletion records `self_user_delete` in the existing `AdminAuditLog`, in the same transaction as deletion. The actor is recorded in metadata, not impersonated as an administrator.
- A self-deleted customer can register again with the verified email. Registration creates a fresh user ID and does not restore the deleted account's permissions, listings, conversations, or cookies.
- The [standard retention period](database-production.md#data-retention) for archived accounts is 30 days from closure. A previously verified account keeps that protection if phone verification is disabled. Replacing a phone retires the old proof 30 days after the successful change.
- When an archive, evidence or financial history requires retaining the old user, its deletion flag and related records remain intact. Its unique email is replaced with a reserved invalid address when the new account is created. The original identity remains available in the existing audit record.
- Administrative deletions take precedence, including permanent deletions and sign-in through another provider using the same verified email. The owner and appointed administrators can reactivate a disabled account. After permanent deletion they can authorize fresh registration from the corresponding audit entry. This approval is tied to the exact deletion. A subsequent deletion requires a new decision. Moderators cannot perform either action.
- The owner and appointed administrators can unlink a reassigned verified number from an active or administratively disabled customer after reviewing the transfer. The operation requires a reason and the current verification timestamp. It leaves the account status intact, cancels outstanding codes and retires the encrypted proof after the standard 30 days, subject to evidence holds. The new holder must verify independently once any short code reservation expires.
- Each decision is audited. Unlinking and allowing registration are independent. Neither transfers account content nor restores credentials. Only the owner can permanently delete an account or reveal a retained phone number.
- Owners and administrators can enter a complete Saudi mobile number in the admin quick search and record filters. The UI sends normalized numbers in request headers. Customers, listings, commissions and reports match current account links. In the audit log the main field covers the subject and related records, and the operator filter searches the acting account.
- New unlink receipts are searchable by the exact released number during the existing proof retention window. A purpose-specific keyed digest stays on the retiring verification row and matches only the same account and verification timestamp. Expired proofs, including those on hold, do not participate. Existing receipts are not backfilled by decrypting history. Use the account ID for older receipts and the email or ID for permanent deletions.
- Unknown legacy soft-deletion causes are denied rather than guessed. Those accounts require an administrator to verify the history and explicitly reactivate them. No production backfill is performed.
- Registration runs in a serializable transaction with at most three attempts for serialization/uniqueness races. Deletion locks the user before recording the cause.
- The retention policy leaves identity-provider verification and the sign-in routes unchanged.

## Verification

Focused unit tests cover both registration entry points, self/admin deletion precedence, unknown legacy records, preserved profile/agreements, and bounded retries. PostgreSQL integration tests exercise actual self-deletion, fresh registration, concurrent cross-provider registration, old-session rejection, retained evidence, explicit administrative reactivation, and blocking after permanent administrative deletion.

The database checks use an isolated loopback PostgreSQL instance. They do not exercise production RDS or live Google/Apple sign-in.
