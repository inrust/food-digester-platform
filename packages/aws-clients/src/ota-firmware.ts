/** APP 单文件上传、对象版本校验和设备下载。 */
import { createHash } from 'node:crypto';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const MAX_PRESIGN_SECONDS = 7 * 24 * 60 * 60;

export interface OtaFirmwareS3Config {
  readonly bucket: string;
  readonly region?: string;
  readonly client?: S3Client;
  readonly now?: () => Date;
  readonly presign?: (
    client: S3Client,
    command: GetObjectCommand | PutObjectCommand,
    expiresIn: number,
  ) => Promise<string>;
}

export interface OtaFirmwareS3Ports {
  readonly storage: {
    statObject(key: string): Promise<{ readonly sizeBytes: number; readonly objectVersion: string } | null>;
    computeSha256(
      key: string,
      objectVersion: string,
      onChunk?: (bytes: Uint8Array) => Promise<void>,
    ): Promise<string | null>;
  };
  readonly uploadUrlSigner: {
    signUpload(input: {
      readonly sha256: string;
      readonly sizeBytes: number;
      readonly key: string;
      readonly expiresAt: Date;
    }): Promise<string>;
  };
  readonly downloadUrlSigner: {
    signDownload(input: {
      readonly objectVersion: string;
      readonly key: string;
      readonly expiresAt: Date;
    }): Promise<string>;
  };
}

function isNotFound(error: unknown): boolean {
  const candidate = error as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return (
    candidate?.name === 'NoSuchKey' || candidate?.name === 'NotFound' || candidate?.$metadata?.httpStatusCode === 404
  );
}

export function createOtaFirmwareS3Ports(config: OtaFirmwareS3Config): OtaFirmwareS3Ports {
  const client = config.client ?? new S3Client(config.region ? { region: config.region } : {});
  const now = config.now ?? (() => new Date());
  const presign =
    config.presign ??
    ((s3: S3Client, command: GetObjectCommand | PutObjectCommand, expiresIn: number) =>
      getSignedUrl(s3, command, { expiresIn }));
  const expiresIn = (expiresAt: Date): number =>
    Math.max(1, Math.min(MAX_PRESIGN_SECONDS, Math.ceil((expiresAt.getTime() - now().getTime()) / 1000)));

  return {
    storage: {
      async statObject(key) {
        try {
          const result = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }));
          return typeof result.ContentLength === 'number' && result.VersionId && result.VersionId !== 'null'
            ? { sizeBytes: result.ContentLength, objectVersion: result.VersionId }
            : null;
        } catch (error) {
          if (isNotFound(error)) return null;
          throw error;
        }
      },
      async computeSha256(key, objectVersion, onChunk) {
        try {
          const result = await client.send(
            new GetObjectCommand({ Bucket: config.bucket, Key: key, VersionId: objectVersion }),
          );
          if (!result.Body || result.VersionId !== objectVersion) return null;
          const hash = createHash('sha256');
          for await (const chunk of result.Body as AsyncIterable<Uint8Array>) {
            hash.update(chunk);
            if (onChunk) await onChunk(chunk);
          }
          return hash.digest('hex');
        } catch (error) {
          if (isNotFound(error)) return null;
          throw error;
        }
      },
    },
    uploadUrlSigner: {
      signUpload: ({ key, expiresAt, sha256, sizeBytes }) =>
        presign(
          client,
          new PutObjectCommand({
            Bucket: config.bucket,
            Key: key,
            ContentLength: sizeBytes,
            ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64'),
          }),
          expiresIn(expiresAt),
        ),
    },
    downloadUrlSigner: {
      async signDownload({ key, expiresAt, objectVersion }) {
        if (!objectVersion || objectVersion === 'null') throw Error('OBJECT_VERSION_REQUIRED');
        const head = await client.send(
          new HeadObjectCommand({ Bucket: config.bucket, Key: key, VersionId: objectVersion }),
        );
        if (head.VersionId !== objectVersion) throw Error('OBJECT_VERSION_UNAVAILABLE');
        return presign(
          client,
          new GetObjectCommand({ Bucket: config.bucket, Key: key, VersionId: objectVersion }),
          expiresIn(expiresAt),
        );
      },
    },
  };
}
