import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const MAX_LISTING_VIDEO_BYTES = 3_000_000;
export const MAX_LISTING_VIDEO_MS = 30_000;

export class ListingVideoError extends Error {
  constructor(public readonly code: string, public readonly status: number) {
    super(code);
  }
}

export function validateListingVideoProbe(probe: {
  format?: { format_name?: string; duration?: string };
  streams?: { codec_type?: string; codec_name?: string; codec_tag_string?: string; duration?: string;
    width?: number; height?: number; disposition?: { attached_pic?: number } }[];
}) {
  const streams = probe.streams ?? [];
  const video = streams.find(stream => stream.codec_type === 'video');
  const audio = streams.filter(stream => stream.codec_type === 'audio');
  const durations = [probe.format?.duration, ...streams.map(stream => stream.duration)].map(Number);
  if (!probe.format?.format_name?.split(',').includes('mp4') || !video ||
      video.codec_name !== 'h264' || !['avc1', 'avc3'].includes(video.codec_tag_string ?? '') ||
      video.disposition?.attached_pic || audio.length > 1 ||
      streams.length !== 1 + audio.length || audio.some(stream => stream.codec_name !== 'aac') ||
      ![video.width, video.height].every(value => Number.isInteger(value) && value! > 0 && value! <= 960) ||
      durations.some(value => !Number.isFinite(value) || value <= 0)) {
    throw new ListingVideoError('invalid_listing_video', 422);
  }
  const durationMs = Math.ceil(Math.max(...durations) * 1000);
  if (durationMs > MAX_LISTING_VIDEO_MS) throw new ListingVideoError('listing_video_too_long', 422);
  return durationMs;
}

export async function inspectListingVideo(bytes: Buffer) {
  if (bytes.length > MAX_LISTING_VIDEO_BYTES || bytes.length < 16 || bytes.toString('ascii', 4, 8) !== 'ftyp')
    throw new ListingVideoError('invalid_listing_video', 422);
  const directory = await mkdtemp(join(tmpdir(), 'souq-listing-video-'));
  try {
    const source = join(directory, 'video.mp4');
    const output = join(directory, 'poster.jpg');
    await writeFile(source, bytes);
    const options = { timeout: 8_000, maxBuffer: 64 * 1024, windowsHide: true };
    const probe = await run(process.env.SMARTSTORE_FFPROBE_PATH || 'ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file,pipe', '-enable_drefs', '0',
      '-show_streams', '-show_format', '-of', 'json', source,
    ], options);
    const durationMs = validateListingVideoProbe(JSON.parse(probe.stdout));
    await run(process.env.SMARTSTORE_FFMPEG_PATH || 'ffmpeg', [
      '-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file,pipe', '-enable_drefs', '0',
      '-threads', '1', '-i', source, '-map', '0:v:0', '-an', '-frames:v', '1', '-filter_threads', '1',
      '-vf', 'scale=480:480:force_original_aspect_ratio=decrease', '-pix_fmt', 'yuvj444p', '-threads', '1', '-q:v', '4', output,
    ], options);
    return { durationMs, poster: await readFile(output) };
  } catch (error) {
    if (error instanceof ListingVideoError) throw error;
    if (error && typeof error === 'object' && 'path' in error && 'code' in error && error.code === 'ENOENT')
      throw new ListingVideoError('listing_video_processor_unavailable', 503);
    throw new ListingVideoError('invalid_listing_video', 422);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
