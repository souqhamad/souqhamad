import assert from 'node:assert/strict';
import test from 'node:test';
import { ListingVideoError, validateListingVideoProbe } from '@/agent/marketplace/listing-video-media';

const video = { codec_type: 'video', codec_name: 'h264', codec_tag_string: 'avc1',
  duration: '30', width: 480, height: 854 };
const audio = { codec_type: 'audio', codec_name: 'aac', duration: '29.98' };
const mp4 = { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '30' };

test('validates a vertical H.264 video with optional AAC audio', () => {
  assert.equal(validateListingVideoProbe({ format: mp4, streams: [video, audio] }), 30_000);
  assert.equal(validateListingVideoProbe({ format: mp4, streams: [video] }), 30_000);
});

test('rejects video that exceeds the duration in any track or the container', () => {
  for (const [format, streams] of [
    [mp4, [video, { ...audio, duration: '30.01' }]],
    [{ ...mp4, duration: '30.01' }, [video]],
  ] as const) {
    assert.throws(() => validateListingVideoProbe({ format, streams: [...streams] }),
      (error: unknown) => error instanceof ListingVideoError && error.code === 'listing_video_too_long');
  }
});

test('rejects fake, oversized, and unsupported video metadata', () => {
  for (const streams of [
    [audio],
    [{ ...video, width: 1920 }],
    [{ ...video, codec_name: 'hevc' }],
    [{ ...video, disposition: { attached_pic: 1 } }],
    [video, { ...audio, duration: 'N/A' }],
    [video, { codec_type: 'subtitle', duration: '15' }],
  ]) {
    assert.throws(() => validateListingVideoProbe({ format: mp4, streams }),
      (error: unknown) => error instanceof ListingVideoError && error.code === 'invalid_listing_video');
  }
});
