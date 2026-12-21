import { constants, createHash, verify, X509Certificate } from 'node:crypto';

// APK Signature Scheme v2/v3, single signer. See https://source.android.com/docs/security/features/apksigning/v2
const V2 = 0x7109871a,
  V3 = 0xf05368c0;
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('APP_INVALID_SIGNATURE');
}
function fields(data: Buffer) {
  const values: Buffer[] = [];
  for (let p = 0; p < data.length;) {
    const end = p + 4 + data.readUInt32LE(p);
    check(end <= data.length && values.length < 256);
    values.push(data.subarray(p + 4, end));
    p = end;
  }
  return values;
}
function single(data: Buffer) {
  const items = fields(data);
  check(items.length === 1);
  return items[0];
}
function signer(block: Buffer, v3: boolean, hasV3: boolean) {
  const data = single(single(block));
  const n = data.readUInt32LE();
  const signed = data.subarray(4, 4 + n);
  const digestLength = signed.readUInt32LE();
  const digestEnd = 4 + digestLength;
  const certEnd = digestEnd + 4 + signed.readUInt32LE(digestEnd);
  if (v3) check(data.subarray(4 + n, 12 + n).equals(signed.subarray(certEnd, certEnd + 8)));
  const attributes = signed.subarray(certEnd + (v3 ? 8 : 0));
  for (const attr of fields(fields(attributes)[0])) {
    if (attr.readUInt32LE() === 0xbeeff00d && attr.readUInt32LE(4) === 3) check(hasV3);
  }
  const [signatures, publicKey, extra] = fields(data.subarray(4 + n + (v3 ? 8 : 0)));
  check(!extra);
  const der = fields(signed.subarray(digestEnd + 4, certEnd))[0];
  const cert = new X509Certificate(der);
  check(cert.raw.equals(der));
  check(cert.publicKey.export({ type: 'spki', format: 'der' }).equals(publicKey));
  const digests = fields(signed.subarray(4, digestEnd));
  const sigs = fields(signatures);
  check(sigs.length && sigs.length === digests.length);
  const hashes = new Map<string, Buffer>();
  for (const [i, signature] of sigs.entries()) {
    const id = signature.readUInt32LE();
    check(id === digests[i].readUInt32LE());
    if (![0x101, 0x102, 0x103, 0x104, 0x201, 0x202, 0x301].includes(id)) continue;
    check(cert.publicKey.asymmetricKeyType === (id < 0x200 ? 'rsa' : id < 0x300 ? 'ec' : 'dsa'));
    const hash = id % 2 ? 'sha256' : 'sha512';
    const key =
      id === 0x101 || id === 0x102
        ? {
            key: cert.publicKey,
            padding: constants.RSA_PKCS1_PSS_PADDING,
            saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
          }
        : cert.publicKey;
    check(verify(hash, signed, key, single(signature.subarray(4))));
    const expected = single(digests[i].subarray(4));
    check(!hashes.has(hash) || hashes.get(hash)?.equals(expected));
    hashes.set(hash, expected);
  }
  check(hashes.size);
  return { certificate: createHash('sha256').update(cert.raw).digest('hex'), hashes };
}

const chunkSize = 1024 * 1024;
function prefix(tag: number, n: number) {
  const header = Buffer.alloc(5);
  header[0] = tag;
  header.writeUInt32LE(n, 1);
  return header;
}
export type ReadAt = (offset: number, length: number) => Promise<Buffer>;
export async function verifySigningBlock(read: ReadAt, directory: Buffer, eocd: Buffer) {
  const offset = eocd.readUInt32LE(16);
  const footer = await read(offset - 24, 24);
  check(footer.subarray(8).equals(Buffer.from('APK Sig Block 42')));
  const size = Number(footer.readBigUInt64LE());
  check(size >= 24 && size <= 4 * chunkSize);
  const start = offset - size - 8;
  const pairs = await read(start, size - 16);
  check(Number(pairs.readBigUInt64LE()) === size);
  const blocks = new Map<number, Buffer>();
  for (let i = 8; i < pairs.length;) {
    const n = Number(pairs.readBigUInt64LE(i));
    const id = pairs.readUInt32LE(i + 8);
    check(n >= 4 && i + 8 + n <= pairs.length && !blocks.has(id));
    if (id === V2 || id === V3) blocks.set(id, pairs.subarray(i + 12, i + 8 + n));
    i += 8 + n;
  }
  check(blocks.size);
  const patched = Buffer.from(eocd);
  patched.writeUInt32LE(start, 16);
  const chunks = Math.ceil(start / chunkSize) + Math.ceil(directory.length / chunkSize) + 1;
  const signers = Array.from(blocks, ([id, block]) => signer(block, id === V3, blocks.has(V3)));
  const certificate = signers[0].certificate;
  const algorithms = new Set(signers.flatMap((s) => [...s.hashes.keys()]));
  for (const algorithm of algorithms) {
    const digest = createHash(algorithm).update(prefix(0x5a, chunks));
    const add = (data: Buffer) =>
      digest.update(createHash(algorithm).update(prefix(0xa5, data.length)).update(data).digest());
    for (let i = 0; i < start; i += chunkSize) add(await read(i, Math.min(chunkSize, start - i)));
    for (let i = 0; i < directory.length; i += chunkSize) add(directory.subarray(i, i + chunkSize));
    add(patched);
    const actual = digest.digest();
    for (const item of signers) {
      check(item.certificate === certificate);
      const expected = item.hashes.get(algorithm);
      if (expected) check(expected.equals(actual));
    }
  }
  return { start, certificate };
}
