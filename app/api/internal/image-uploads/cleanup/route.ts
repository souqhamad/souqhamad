import { runCleanupCycle } from '@/lib/admin/cleanup-cycle';
import { directImageRoute, imageUploadWorkerAuthorized } from '@/lib/api/direct-image-upload-route';
import { noStoreHeaders } from '@/lib/api/no-store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: Request) {
  if (!imageUploadWorkerAuthorized(request)) return Response.json({ error: 'worker_auth_required' }, { status: 401, headers: noStoreHeaders });
  return directImageRoute(() => runCleanupCycle());
}
