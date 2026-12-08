import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectListingVideo, ListingVideoError, MAX_LISTING_VIDEO_BYTES, validateListingVideoProbe } from '@/agent/marketplace/listing-video-media';

const video = { codec_type: 'video', codec_name: 'h264', codec_tag_string: 'avc1',
  duration: '30', width: 480, height: 854 };
const audio = { codec_type: 'audio', codec_name: 'aac', duration: '29.98' };
const mp4 = { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '30' };

test('validates a vertical H.264 video with optional AAC audio', () => {
  assert.deepEqual(validateListingVideoProbe({ format: mp4, streams: [video, audio] }), { durationMs: 30_000, width: 480, height: 854 });
  assert.equal(validateListingVideoProbe({ format: mp4, streams: [video] }).durationMs, 30_000);
});

test('preserves original 4K geometry and respects rotation within the duration limit', () => {
  for (const seconds of [27, 30]) {
    const result = validateListingVideoProbe({
      format: { ...mp4, duration: String(seconds) },
      streams: [{ ...video, duration: String(seconds), width: 3840, height: 2160, side_data_list: [{ rotation: -90 }] }],
    });
    assert.deepEqual(result, { durationMs: seconds * 1000, width: 2160, height: 3840 });
  }
});

test('rejects metadata without a real video track or usable dimensions', () => {
  for (const streams of [
    [audio],
    [{ ...video, width: 0 }],
    [{ ...video, disposition: { attached_pic: 1 } }],
  ]) {
    assert.throws(() => validateListingVideoProbe({ format: mp4, streams }),
      (error: unknown) => error instanceof ListingVideoError && error.code === 'invalid_listing_video');
  }
});

test('distinguishes an unsupported codec and an oversized file', async () => {
  assert.throws(() => validateListingVideoProbe({ format: mp4, streams: [{ ...video, codec_name: 'hevc' }] }),
    (error: unknown) => error instanceof ListingVideoError && error.code === 'listing_video_unsupported');
  await assert.rejects(inspectListingVideo(Buffer.alloc(MAX_LISTING_VIDEO_BYTES + 1)),
    (error: unknown) => error instanceof ListingVideoError && error.code === 'listing_video_too_large' && error.status === 413);
});

test('rejects uploads over the duration limit and keeps historical reviews eligible', () => {
  const probe = { format: mp4, streams: [{ ...video, duration: '30.001' }] };
  assert.throws(() => validateListingVideoProbe(probe),
    (error: unknown) => error instanceof ListingVideoError && error.code === 'listing_video_too_long' && error.status === 422);
  assert.equal(validateListingVideoProbe(probe, Infinity).durationMs, 30_001);
});
