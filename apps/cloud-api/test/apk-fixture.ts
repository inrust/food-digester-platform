import { createHash, sign, X509Certificate } from 'node:crypto';
import { crc32 } from 'node:zlib';
import forge from 'node-forge';
import { certificateForCsr, csrFixture } from './certificate-fixtures.js';

// Non-installable ZIP with a binary Android manifest and an ephemeral APK v2 test signer.
const { csrPem, pair } = csrFixture('OTA-LOCAL');
const cert = new X509Certificate(certificateForCsr(csrPem, 'OTA-LOCAL').certificatePem);
const cat = (...parts: Buffer[]) => Buffer.concat(parts);
const u32 = (...values: number[]) => {
  const out = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => out.writeUInt32LE(v, i * 4));
  return out;
};
const field = (...parts: Buffer[]) => {
  const data = cat(...parts);
  return cat(u32(data.length), data);
};
const hash = (...parts: Buffer[]) =>
  createHash('sha256')
    .update(cat(...parts))
    .digest();

function manifest(version: string, flag: string) {
  const strings = [
    'versionCode',
    'versionName',
    'manifest',
    'application',
    'package',
    'example.test',
    version,
    'http://schemas.android.com/apk/res/android',
    flag,
  ];
  const values = strings.map((s) => cat(Buffer.from([s.length, 0]), Buffer.from(s, 'utf16le'), Buffer.alloc(2)));
  const pool = cat(
    u32(strings.length, 0, 0, 28 + 4 * strings.length, 0),
    u32(...values.map((_, i) => cat(...values.slice(0, i)).length)),
    ...values,
  );
  const none = 0xffffffff;
  const attr = (ns: number, key: number, type: number, value: number) =>
    u32(ns, key, none, type * 0x1000000 + 8, value);
  const node = (id: number, ...attrs: Buffer[]) =>
    cat(u32(0x100102, 36 + 20 * attrs.length, 1, none, none, id, 0x140014, attrs.length, 0), ...attrs);
  const close = (id: number) => u32(0x100103, 24, 1, none, none, id);
  const content = cat(
    u32(0x1c0001, pool.length + 8),
    pool,
    u32(0x80180, 16, 0x0101021b, 0x0101021c),
    node(2, attr(7, 0, 16, 7), attr(7, 1, 3, 6), attr(none, 4, 3, 5)),
    node(3, ...(flag ? [attr(7, 8, 18, none)] : [])),
    close(3),
    close(2),
  );
  return cat(u32(0x80003, content.length + 8), content);
}

export function apkFixture(version = '3.1.1', flag = '', payload = 'local-dex') {
  const files: Buffer[] = [],
    entries: Buffer[] = [];
  for (const [name, data] of [
    ['AndroidManifest.xml', manifest(version, flag)],
    ['classes.dex', Buffer.from(payload)],
  ] as const) {
    const filename = Buffer.from(name);
    const common = cat(u32(20, 0), Buffer.alloc(2), u32(crc32(data), data.length, data.length, filename.length));
    entries.push(
      cat(u32(0x02014b50), Buffer.from([20, 0]), common, Buffer.alloc(10), u32(cat(...files).length), filename),
    );
    files.push(cat(u32(0x04034b50), common, filename, data));
  }
  const contents = cat(...files),
    directory = cat(...entries);
  const end = (offset: number) => cat(u32(0x06054b50, 0, 0x20002, directory.length, offset), Buffer.alloc(2));
  const chunks = [contents, directory, end(contents.length)].map((b) => hash(Buffer.from([0xa5]), field(b)));
  const digest = hash(Buffer.from([0x5a]), u32(3), ...chunks);
  const signed = cat(field(field(u32(0x103), field(digest))), field(field(cert.raw)), field());
  const signature = sign('sha256', signed, forge.pki.privateKeyToPem(pair.privateKey));
  const signer = field(
    field(signed),
    field(field(u32(0x103), field(signature))),
    field(cert.publicKey.export({ type: 'spki', format: 'der' })),
  );
  const entry = cat(u32(0x7109871a), field(signer));
  const size = u32(entry.length + 32, 0);
  const block = cat(size, u32(entry.length, 0), entry, size, Buffer.from('APK Sig Block 42'));
  return cat(contents, block, directory, end(contents.length + block.length));
}
