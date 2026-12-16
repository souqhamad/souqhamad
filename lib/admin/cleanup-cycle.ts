import { retryPendingEvidence } from '@/agent/marketplace/evidence';
import { cleanupExpiredDirectImageUploads } from '@/agent/marketplace/direct-image-uploads';
import { cleanupPendingImageObjects } from '@/agent/marketplace/image-object-cleanup';
import { cleanupListingVideos } from '@/agent/marketplace/listing-video';
import { drainNotificationDeliveries } from '@/lib/push/delivery-jobs';
import { recordScheduledCleanup, runScheduledCleanup } from './scheduled-cleanup';
import type { CleanupCounts } from './cleanup-stats';

const tasks = {
  evidence: retryPendingEvidence, retention: runScheduledCleanup, uploads: cleanupExpiredDirectImageUploads,
  objects: cleanupPendingImageObjects, notifications: drainNotificationDeliveries, videos: cleanupListingVideos,
  audit: recordScheduledCleanup,
};
export type CleanupCycleJobs = { [K in keyof typeof tasks]: typeof tasks[K] };

// The worker still receives the original upload counters. Report the entire
// cycle separately, including failures where a task returned normally.
export async function runCleanupCycle(jobs: CleanupCycleJobs = tasks) {
  const counts: CleanupCounts = {};
  const failed = new Set<keyof typeof tasks>();
  let stage: keyof typeof tasks = 'evidence';
  let completed = false;
  const record = async () => {
    try { await jobs.audit(counts, failed.size > 0); }
    catch { failed.add('audit'); }
    const outcome = !completed ? 'failed' : failed.size ? 'partial' : 'complete';
    const summary = `[scheduled_cleanup] outcome=${outcome} stages=${[...failed].join(',') || 'none'}`;
    if (failed.size) console.warn(summary);
    else console.info(summary);
  };
  try {
    await jobs.evidence(() => failed.add('evidence')).catch(() => failed.add('evidence'));
    stage = 'retention';
    const retention = await jobs.retention();
    Object.assign(counts, retention.counts);
    if (retention.incomplete) failed.add(stage);
    stage = 'uploads';
    const uploads = await jobs.uploads();
    counts.uploads = uploads.cleaned;
    if (uploads.incomplete > 0) failed.add(stage);
    stage = 'objects';
    const objects = await jobs.objects();
    counts.objects = objects.cleaned;
    if (objects.inspected > objects.cleaned) failed.add(stage);
    stage = 'notifications';
    const notifications = await jobs.notifications(10);
    if (notifications.inspected > notifications.completed) failed.add(stage);
    stage = 'videos';
    const videos = await jobs.videos(undefined, () => failed.add('videos'));
    counts.videos = videos;
    completed = true;
    await record();
    return { conversations: (counts.conversations ?? 0) + (counts.emptyConversations ?? 0) + (counts.endedListingConversations ?? 0), ...uploads, objects, notifications, videos,
      maintenanceIncomplete: failed.size > 0 };
  } catch (error) {
    failed.add(stage);
    await record();
    throw error;
  }
}
