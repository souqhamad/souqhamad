import { retryPendingEvidence } from '@/agent/marketplace/evidence';
import { recordScheduledCleanup, runScheduledCleanup } from '@/lib/admin/scheduled-cleanup';
import { drainNotificationDeliveries } from '@/lib/push/delivery-jobs';
import { cleanupExpiredDirectImageUploads } from '@/agent/marketplace/direct-image-uploads';
import { directImageRoute, imageUploadWorkerAuthorized } from '@/lib/api/direct-image-upload-route';
import { noStoreHeaders } from '@/lib/api/no-store';
import { cleanupPendingImageObjects } from '@/agent/marketplace/image-object-cleanup';
import { cleanupListingVideos } from '@/agent/marketplace/listing-video';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: Request) {
  if (!imageUploadWorkerAuthorized(request)) return Response.json({ error: 'worker_auth_required' }, { status: 401, headers: noStoreHeaders });
  return directImageRoute(async () => {
    await retryPendingEvidence().catch(() => console.warn('[evidence] retry_failed'));
    const { counts, incomplete } = await runScheduledCleanup();
    let partial = true;
    try {
      const uploads = await cleanupExpiredDirectImageUploads();
      counts.uploads = uploads.cleaned;
      const objects = await cleanupPendingImageObjects();
      counts.objects = objects.cleaned;
      const notifications = await drainNotificationDeliveries(10);
      const videos = await cleanupListingVideos();
      counts.videos = videos;
      partial = incomplete || uploads.incomplete > 0 || objects.inspected > objects.cleaned;
      return { conversations: counts.conversations ?? 0, ...uploads, objects, notifications, videos };
    } finally {
      await recordScheduledCleanup(counts, partial).catch(() => console.warn('[scheduled_cleanup] audit_failed'));
    }
  });
}
