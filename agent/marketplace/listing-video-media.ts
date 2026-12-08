import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const MAX_LISTING_VIDEO_BYTES = 3_000_000;
export const MAX_LISTING_VIDEO_MS = 30_000;
let activeInspections = 0;

export class ListingVideoError extends Error {
  constructor(public readonly code: string, public readonly status: number) {
    super(code);
  }
}

type VideoProbe = {
  format?: { format_name?: string; duration?: string };
  streams?: { codec_type?: string; codec_name?: string; codec_tag_string?: string; duration?: string;
    width?: number; height?: number; disposition?: { attached_pic?: number };
    side_data_list?: { rotation?: number }[]; tags?: { rotate?: string };
    sample_aspect_ratio?: string }[];
};

export function validateListingVideoProbe(probe: VideoProbe, maxDurationMs = MAX_LISTING_VIDEO_MS) {
  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const audio = streams.filter(stream => stream.codec_type === 'audio');
  const durations = [probe.format?.duration, video?.duration, ...audio.map(stream => stream.duration)]
    .map(Number).filter(value => Number.isFinite(value) && value > 0);
  if (!video || ![video.width, video.height].every(value => Number.isInteger(value) && value! > 0) || !durations.length)
    throw new ListingVideoError('invalid_listing_video', 422);
  if (!probe.format?.format_name?.split(',').includes('mp4') ||
      video.codec_name !== 'h264' || !['avc1', 'avc3'].includes(video.codec_tag_string ?? '') ||
      audio.some(stream => stream.codec_name !== 'aac'))
    throw new ListingVideoError('listing_video_unsupported', 422);

  const durationMs = Math.ceil(Math.max(...durations) * 1000);
  if (durationMs > maxDurationMs) throw new ListingVideoError('listing_video_too_long', 422);
  const [pixelWidth, pixelHeight] = (video.sample_aspect_ratio ?? '').split(':').map(Number);
  const sar = pixelWidth > 0 && pixelHeight > 0 ? pixelWidth / pixelHeight : 1;
  const rotation = Number(video.side_data_list?.find(entry => Number.isFinite(entry.rotation))?.rotation ?? video.tags?.rotate ?? 0);
  const portrait = Math.abs(Math.round(rotation) % 180) === 90;
  const correctedWidth = Math.min(2_147_483_647, Math.max(1, Math.round(video.width! * sar)));
  return {
    durationMs: durationMs <= 2_147_483_647 ? durationMs : null,
    width: portrait ? video.height! : correctedWidth,
    height: portrait ? correctedWidth : video.height!,
  };
}

export async function inspectListingVideo(bytes: Buffer, maxDurationMs = MAX_LISTING_VIDEO_MS) {
  if (bytes.length > MAX_LISTING_VIDEO_BYTES) throw new ListingVideoError('listing_video_too_large', 413);
  if (bytes.length < 16)
    throw new ListingVideoError('invalid_listing_video', 422);
  if (activeInspections >= 2) throw new ListingVideoError('listing_video_processor_busy', 503);
  activeInspections++;
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), 'souq-listing-video-'));
    const source = join(directory, 'video.mp4');
    const output = join(directory, 'poster.jpg');
    await writeFile(source, bytes);
    const options = { timeout: 8_000, maxBuffer: 64 * 1024, windowsHide: true };
    const probe = await run(process.env.SMARTSTORE_FFPROBE_PATH || 'ffprobe', [
      '-v', 'error', '-max_alloc', '134217728', '-protocol_whitelist', 'file,pipe', '-f', 'mov', '-enable_drefs', '0',
      '-show_entries', 'format=format_name,duration:stream=codec_type,codec_name,codec_tag_string,duration,width,height,sample_aspect_ratio:stream_disposition=attached_pic:stream_tags=rotate:stream_side_data=rotation',
      '-of', 'json', source,
    ], options);
    const media = validateListingVideoProbe(JSON.parse(probe.stdout), maxDurationMs);
    const ffmpeg = process.env.SMARTSTORE_FFMPEG_PATH || 'ffmpeg';
    const input = [
      '-nostdin', '-v', 'error', '-xerror', '-max_alloc', '134217728',
      '-protocol_whitelist', 'file,pipe', '-f', 'mov', '-enable_drefs', '0',
      '-threads', '1', '-i', source,
    ];
    // Walk the packet stream for truncation without decoding or rewriting the uploaded clip.
    await run(ffmpeg, [...input, '-map', '0:V:0', '-map', '0:a?', '-c', 'copy', '-f', 'null', '-'], options);
    await run(ffmpeg, [
      ...input, '-map', '0:V:0', '-an', '-frames:v', '1', '-filter_threads', '1',
      '-vf', 'scale=480:480:force_original_aspect_ratio=decrease', '-pix_fmt', 'yuvj444p', '-threads', '1', '-q:v', '4', output,
    ], options);
    return { ...media, poster: await readFile(output) };
  } catch (error) {
    if (error instanceof ListingVideoError) throw error;
    if (error && typeof error === 'object' && 'path' in error && 'code' in error && error.code === 'ENOENT')
      throw new ListingVideoError('listing_video_processor_unavailable', 503);
    if (error && typeof error === 'object' && 'code' in error && ['ENOSPC', 'EACCES', 'EMFILE'].includes(String(error.code)))
      throw new ListingVideoError('listing_video_processor_unavailable', 503);
    if (error && typeof error === 'object' && 'killed' in error && error.killed)
      throw new ListingVideoError('listing_video_processor_busy', 503);
    throw new ListingVideoError('invalid_listing_video', 422);
  } finally {
    activeInspections--;
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}
