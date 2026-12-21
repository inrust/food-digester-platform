import { randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import type { AppUpload } from '@fdp/database';
import type { OtaPackageStorage } from './storage.js';
import { readManifest } from './apk-manifest.js';
import { verifySigningBlock, type ReadAt } from './apk-signature.js';

const MiB = 1024 * 1024;
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('APP_INVALID_APK');
}

/** Read only the ZIP directory and the bounded manifest. Never extract archive paths. */
async function inspect(read: ReadAt, size: number) {
  const tail = await read(Math.max(0, size - 65557), Math.min(size, 65557));
  const offset = tail.lastIndexOf(Buffer.from('504b0506', 'hex'));
  check(offset >= 0);
  const end = tail.subarray(offset);
  check(end.length === 22 + end.readUInt16LE(20) && end.readUInt32LE(4) === 0);
  const entries = end.readUInt16LE(10);
  const length = end.readUInt32LE(12),
    position = end.readUInt32LE(16);
  check(
    entries === end.readUInt16LE(8) && entries < 65535 && length <= 16 * MiB && position + length + end.length === size,
  );
  const directory = await read(position, length);
  const { start, certificate } = await verifySigningBlock(read, directory, end);
  let manifest: Buffer | undefined;
  let dex = false;
  let p = 0;
  for (let i = 0; i < entries; i++) {
    check(directory.readUInt32LE(p) === 0x02014b50);
    const nameLength = directory.readUInt16LE(p + 28);
    const next = p + 46 + nameLength + directory.readUInt16LE(p + 30) + directory.readUInt16LE(p + 32);
    const name = directory.toString('utf8', p + 46, p + 46 + nameLength);
    check(next <= length && directory.readUInt32LE(p + 42) < start && !(directory.readUInt16LE(p + 8) & 1));
    if (name === 'classes.dex') {
      check(!dex && directory.readUInt32LE(p + 24) > 0);
      dex = true;
    }
    if (name === 'AndroidManifest.xml') {
      check(!manifest);
      const method = directory.readUInt16LE(p + 10);
      const packed = directory.readUInt32LE(p + 20),
        unpacked = directory.readUInt32LE(p + 24);
      const local = directory.readUInt32LE(p + 42);
      check((method === 0 || method === 8) && packed <= 4 * MiB && unpacked <= 4 * MiB);
      const header = await read(local, 30 + nameLength);
      check(
        header.readUInt32LE() === 0x04034b50 &&
          header.readUInt16LE(8) === method &&
          header.readUInt16LE(26) === nameLength &&
          header.toString('utf8', 30) === name,
      );
      const dataOffset = local + header.length + header.readUInt16LE(28);
      check(dataOffset + packed <= start);
      const data = await read(dataOffset, packed);
      manifest = method === 0 ? data : inflateRawSync(data, { maxOutputLength: 4 * MiB });
      check(manifest.length === unpacked && crc32(manifest) === directory.readUInt32LE(p + 16));
    }
    p = next;
  }
  check(p === length && dex && manifest);
  return { ...readManifest(manifest), certificate };
}

/** Stream the pinned version once. The unlinked file is reclaimed even on worker termination. */
export async function inspectUpload(
  storage: OtaPackageStorage,
  s: Pick<AppUpload, 's3Key' | 'objectVersion' | 'sizeBytes' | 'sha256'>,
) {
  const path = join(tmpdir(), 'ota-' + randomUUID());
  const file = await open(path, 'wx+', 0o600);
  try {
    await unlink(path);
    let size = 0;
    const digest = await storage.computeSha256(s.s3Key, s.objectVersion!, async (chunk) => {
      size += chunk.length;
      if (size > s.sizeBytes) throw Error('APP_SIZE_MISMATCH');
      await file.writeFile(chunk);
    });
    if (digest !== s.sha256) throw Error('APP_HASH_MISMATCH');
    if (size !== s.sizeBytes) throw Error('APP_SIZE_MISMATCH');
    const read: ReadAt = async (offset, length) => {
      check(offset >= 0 && length >= 0 && offset + length <= size);
      const buf = Buffer.alloc(length);
      let n = 0;
      while (n < length) {
        const { bytesRead } = await file.read(buf, n, length - n, offset + n);
        if (!bytesRead) throw Error('APP_VERIFY_ERROR');
        n += bytesRead;
      }
      return buf;
    };
    try {
      return await inspect(read, size);
    } catch (err) {
      if (err instanceof Error && (err.message.startsWith('APP_') || 'syscall' in err)) throw err;
      throw Error('APP_INVALID_APK');
    }
  } finally {
    await file.close();
  }
}
