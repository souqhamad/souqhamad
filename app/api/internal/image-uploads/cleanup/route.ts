import { retryPendingEvidence } from '@/agent/marketplace/evidence';
import { cleanupPhoneVerification } from '@/lib/auth/phone-verification';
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
    await cleanupPhoneVerification();
    await retryPendingEvidence().catch(() => console.warn('[evidence] retry_failed'));
    // Inbox visibility is not permission to purge conversation history.
    return ({ conversations: 0, ...await cleanupExpiredDirectImageUploads(),
    objects: await cleanupPendingImageObjects(), notifications: await drainNotificationDeliveries(10),
    videos: await cleanupListingVideos() });
  });
}
