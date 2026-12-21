import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { assert, describe, test, expect } from 'vitest';
import { createOtaFirmwareS3Ports } from '../src/ota-firmware.js';

describe('OTA 固件 AWS 生产适配器', () => {
  test('S3 对象校验、流式 Hash 与 15 分钟 PUT/GET 预签名', async () => {
    const sent: unknown[] = [];
    const client = {
      async send(command: unknown) {
        sent.push(command);
        if (command instanceof HeadObjectCommand) return { ContentLength: 3, VersionId: 'v1' };
        if (command instanceof GetObjectCommand) {
          return {
            VersionId: 'v1',
            Body: (async function* () {
              yield Buffer.from('abc');
            })(),
          };
        }
        return {};
      },
    } as unknown as S3Client;
    const signed: Array<{ command: unknown; expiresIn: number }> = [];
    const ports = createOtaFirmwareS3Ports({
      bucket: 'fdp-ota',
      client,
      now: () => new Date('2026-09-09T00:00:00Z'),
      presign: async (_client, command, expiresIn) => {
        signed.push({ command, expiresIn });
        return `https://signed.example/${signed.length}`;
      },
    });

    assert.deepEqual(await ports.storage.statObject('firmware-packages/a'), { sizeBytes: 3, objectVersion: 'v1' });
    let streamed = '';
    assert.equal(
      await ports.storage.computeSha256('firmware-packages/a', 'v1', async (chunk) => {
        streamed += Buffer.from(chunk).toString();
      }),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    assert.equal(streamed, 'abc');
    await ports.uploadUrlSigner.signUpload({
      sizeBytes: 3,
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      key: 'firmware-packages/a',
      expiresAt: new Date('2026-09-09T00:15:00Z'),
    });
    await ports.downloadUrlSigner.signDownload({
      objectVersion: 'v1',
      key: 'firmware-packages/a',
      expiresAt: new Date('2026-09-09T00:15:00Z'),
    });

    assert.equal((signed[1].command as GetObjectCommand).input.VersionId, 'v1');
    assert.equal((sent[1] as GetObjectCommand).input.VersionId, 'v1');
    const put = (signed[0].command as PutObjectCommand).input;
    assert.equal(put.ContentLength, 3);
    assert.equal(
      put.ChecksumSHA256,
      Buffer.from('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'hex').toString('base64'),
    );
    assert.instanceOf(sent[0], HeadObjectCommand);
    assert.instanceOf(sent[1], GetObjectCommand);
    assert.instanceOf(signed[0]?.command, PutObjectCommand);
    assert.instanceOf(signed[1]?.command, GetObjectCommand);
    assert.deepEqual(
      signed.map((item) => item.expiresIn),
      [900, 900],
    );
  });

  test('缺失或错位的对象版本不签发下载地址', async () => {
    let signed = 0;
    const ports = createOtaFirmwareS3Ports({
      bucket: 'fdp-ota',
      client: { send: async () => ({ VersionId: 'replacement' }) } as unknown as S3Client,
      presign: async () => {
        signed++;
        return 'unused';
      },
    });
    for (const objectVersion of ['', 'null', 'pinned']) {
      await expect(
        ports.downloadUrlSigner.signDownload({ key: 'app', objectVersion, expiresAt: new Date() }),
      ).rejects.toThrow(/OBJECT_VERSION/);
    }
    assert.equal(signed, 0);
  });
});
