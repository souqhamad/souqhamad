import { crc32 } from 'node:zlib';
import { createHash } from 'node:crypto';
import { readEvidenceObject } from './object-storage';
import { noStoreHeaders } from '@/lib/api/no-store';

type Asset = { objectKey: string; mediaType: string | null; sha256: string | null };
const extensions: Record<string,string> = { 'image/jpeg':'jpg', 'image/webp':'webp', 'image/png':'png',
  'image/avif':'avif', 'image/gif':'gif', 'video/mp4':'mp4' };

// Stored ZIP entries. File names are generated locally, never taken from a URL
// or a customer's text. Keep only one verified object in memory at a time.
async function* archive(json: string, assets: Asset[]) {
  const directory: Buffer[] = [];
  let offset = 0;
  function* entry(name: string, data: Buffer) {
    const filename = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20,4);
    header.writeUInt16LE(33,12); // DOS date 1980-01-01, no source filesystem date.
    header.writeUInt32LE(crc32(data),14);
    header.writeUInt32LE(data.length,18);
    header.writeUInt32LE(data.length,22);
    header.writeUInt16LE(filename.length,26);
    const index = Buffer.alloc(46);
    index.writeUInt32LE(0x02014b50);
    index.writeUInt16LE(20,4);
    header.copy(index,6,4,30);
    index.writeUInt32LE(offset,42);
    directory.push(Buffer.concat([index,filename]));
    offset += header.length + filename.length + data.length;
    if (offset >= 0xffffffff || directory.length >= 65535) throw new Error('archive_too_large');
    yield Buffer.concat([header,filename]);
    yield data;
  }
  const manifest = [];
  for (const [i,asset] of assets.entries()) {
    const data = await readEvidenceObject(asset.objectKey);
    if (createHash('sha256').update(data).digest('hex') !== asset.sha256) throw new Error('evidence_integrity_failed');
    const file = 'media/' + (i+1) + '.' + (extensions[asset.mediaType ?? ''] ?? 'bin');
    manifest.push({ file, sha256: asset.sha256, bytes: data.length });
    yield* entry(file,data);
  }
  yield* entry('case.json', Buffer.from(json));
  yield* entry('manifest.json', Buffer.from(JSON.stringify([{ file: 'case.json',
    sha256: createHash('sha256').update(json).digest('hex'), bytes: Buffer.byteLength(json) }, ...manifest], null, 2)));
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length,8);
  end.writeUInt16LE(directory.length,10);
  end.writeUInt32LE(central.length,12);
  end.writeUInt32LE(offset,16);
  yield central;
  yield end;
}

export function downloadEvidence(json: string, assets: Asset[]) {
  const stream = archive(json, assets);
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await stream.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() { await stream.return(); },
  }), { headers: { ...noStoreHeaders, 'Content-Type':'application/zip',
    'X-Content-Type-Options':'nosniff','Content-Disposition':'attachment; filename="souq-hamad-case.zip"' } });
}
