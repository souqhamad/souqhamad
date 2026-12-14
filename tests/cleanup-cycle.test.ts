import assert from 'node:assert/strict';
import test from 'node:test';
import type { CleanupCycleJobs } from '@/lib/admin/cleanup-cycle';
import { runCleanupCycle } from '@/lib/admin/cleanup-cycle';

function fixture(overrides: Partial<CleanupCycleJobs> = {}) {
  const recorded: Array<{ counts: unknown; incomplete: boolean }> = [];
  const jobs = {
    evidence: async () => {},
    retention: async () => ({ counts: { conversations: 2 }, incomplete: false }),
    uploads: async () => ({ cleaned: 3, inspected: 3, incomplete: 0, remaining: false }),
    objects: async () => ({ cleaned: 4, inspected: 4 }),
    notifications: async () => ({ inspected: 2, completed: 2, retried: 0 }),
    videos: async () => 1,
    audit: async (counts: unknown, incomplete: boolean) => { recorded.push({ counts, incomplete }); },
    ...overrides,
  };
  return { jobs: jobs as CleanupCycleJobs, recorded };
}

test('the scheduled cleanup reports partial jobs and keeps returned deletion counts', async () => {
  const f = fixture({
    evidence: async onFailure => { onFailure?.(); },
    retention: async () => ({ counts: { phoneProofs: 1 }, incomplete: true }),
    uploads: async () => ({ cleaned: 2, inspected: 3, incomplete: 1, remaining: true }),
    objects: async () => ({ cleaned: 0, inspected: 2 }),
    notifications: async () => ({ inspected: 2, completed: 1, retried: 1 }),
    videos: async (_listingId, onFailure) => { onFailure?.(); return 0; },
  });
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = message => { warnings.push(String(message)); };
  try {
    const response = await runCleanupCycle(f.jobs);
    assert.equal(response.maintenanceIncomplete, true);
    assert.equal(response.cleaned, 2);
    assert.equal(response.objects.inspected, 2);
    assert.deepEqual(f.recorded, [{ counts: { phoneProofs: 1, uploads: 2, objects: 0, videos: 0 }, incomplete: true }]);
    assert.equal(warnings.some(value => value.includes('evidence,retention,uploads,objects,notifications,videos')), true);
    assert.equal(warnings.join('').includes('private'), false);
  } finally { console.warn = original; }
});

test('a failed cleanup stage is recorded and fails the scheduled request', async () => {
  const f = fixture({ uploads: async () => { throw new Error('private storage URL'); } });
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = message => { warnings.push(String(message)); };
  try {
    await assert.rejects(runCleanupCycle(f.jobs), /private storage URL/);
    assert.deepEqual(f.recorded, [{ counts: { conversations: 2 }, incomplete: true }]);
    assert.equal(warnings.some(value => value.includes('uploads')), true);
    assert.equal(warnings.join('').includes('private storage URL'), false);
  } finally { console.warn = original; }
});
