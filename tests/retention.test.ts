import assert from 'node:assert/strict';
import test from 'node:test';
import { retentionDeadline as accountDeadline } from '@/lib/auth/phone-verification';
import { retentionDays } from '@/lib/platform/policies';
import { retentionCutoff, retentionDeadline, retentionMs } from '@/lib/platform/retention';
import { summarizeCleanup } from '@/lib/admin/cleanup-stats';
import { runScheduledCleanup } from '@/lib/admin/scheduled-cleanup';

test('the hourly job is inert outside PostgreSQL and the dashboard exposes only aggregate counters', async t => {
  const previous = process.env.SMARTSTORE_MARKETPLACE_STORE;
  t.after(() => {
    if (previous === undefined) delete process.env.SMARTSTORE_MARKETPLACE_STORE;
    else process.env.SMARTSTORE_MARKETPLACE_STORE = previous;
  });
  process.env.SMARTSTORE_MARKETPLACE_STORE = 'memory';
  assert.deepEqual(await runScheduledCleanup(), { counts: {}, incomplete: false });
  const createdAt = new Date();
  assert.deepEqual(summarizeCleanup([
    { createdAt, metadata: { counts: { listings: 1, conversations: 2, phone: 'private', other: 42 } } },
    { createdAt, metadata: { incomplete: true, counts: { listings: 4, challenges: -1, visits: 'invalid' } } },
  ]), { lastActivity: createdAt.toISOString(), counts: { listings: 5, conversations: 2 }, incomplete: true });
});

test('retention uses 30 elapsed days across month and year boundaries', () => {
  assert.equal(retentionDays, 30);
  assert.equal(retentionMs, 720 * 3_600_000);
  for (const start of ['2026-12-13T00:00:00+03:00', '2028-02-29T23:59:59.999Z']) {
    const from = new Date(start);
    const deadline = retentionDeadline(from);
    assert.equal(deadline.getTime(), Date.parse(start) + 30 * 86_400_000);
    assert.deepEqual(retentionCutoff(deadline), from);
    assert.ok(retentionCutoff(new Date(deadline.getTime() - 1)) < from);
  }
});

test('the approved account period is available by default and cannot be overridden', t => {
  const previous = process.env.SMARTSTORE_ACCOUNT_RETENTION_DAYS;
  t.after(() => {
    if (previous === undefined) delete process.env.SMARTSTORE_ACCOUNT_RETENTION_DAYS;
    else process.env.SMARTSTORE_ACCOUNT_RETENTION_DAYS = previous;
  });
  const start = new Date('2026-12-13T00:00:00Z');
  delete process.env.SMARTSTORE_ACCOUNT_RETENTION_DAYS;
  assert.equal(accountDeadline(start).toISOString(), '2027-01-12T00:00:00.000Z');
  for (const setting of ['', '30']) {
    process.env.SMARTSTORE_ACCOUNT_RETENTION_DAYS = setting;
    assert.deepEqual(accountDeadline(start), retentionDeadline(start));
  }
  for (const setting of ['0', '14', '180', '30days']) {
    process.env.SMARTSTORE_ACCOUNT_RETENTION_DAYS = setting;
    assert.throws(() => accountDeadline(start), /Conflicting account retention/);
  }
});
