import { createPublicKey, verify, constants } from 'node:crypto';
import type { Prisma } from './generated/client.js';
import type { DbClient } from './transaction.js';

export type AppRelease = Prisma.OtaAppReleaseGetPayload<object>;
export type AppPackage = Prisma.FirmwarePackageGetPayload<object>;
export type AppUpload = Prisma.OtaAppUploadGetPayload<object>;
export const APP_POLICY = 'FDP-OTA-APP-v2';
export const APP_MAX_BYTES = 536870912;
const segment = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,63}$/;
const digest = /^[0-9a-f]{64}$/;
type ReleaseFields = Omit<AppRelease, 'signature' | 'revokedAt' | 'createdAt'>;

/** Fixed, positional JSON array. Signed by the protected build job only. */
export function appReleasePayload(r: ReleaseFields) {
  return Buffer.from(
    JSON.stringify([
      APP_POLICY,
      r.id,
      r.environment,
      r.keyId,
      r.model,
      'APP',
      r.applicationId,
      r.version,
      r.versionCode,
      r.sizeBytes,
      r.sha256,
      r.certificateSha256,
    ]),
    'utf8',
  );
}

export interface AppTrust {
  keyId: string;
  publicKey: string;
  applicationId: string;
  certificateSha256: string;
  models: string[];
}

export function appTrust(): AppTrust[] {
  try {
    const policies = JSON.parse(process.env.OTA_APP_TRUST_JSON ?? '[]') as AppTrust[];
    if (!Array.isArray(policies) || !process.env.ENV_NAME) return [];
    return policies.filter(
      (t) =>
        typeof t.keyId === 'string' &&
        segment.test(t.keyId) &&
        typeof t.publicKey === 'string' &&
        t.publicKey.startsWith('-----BEGIN PUBLIC KEY-----') &&
        typeof t.applicationId === 'string' &&
        /^[A-Za-z][\w]*(\.[a-zA-Z][\w]*)+$/.test(t.applicationId) &&
        digest.test(t.certificateSha256) &&
        Array.isArray(t.models) &&
        t.models.every((m) => typeof m === 'string' && segment.test(m)),
    );
  } catch {
    return [];
  }
}

export function verifyAppRelease(r: AppRelease): boolean {
  if (
    typeof r.keyId !== 'string' ||
    !segment.test(r.keyId) ||
    typeof r.signature !== 'string' ||
    r.revokedAt !== null ||
    r.environment !== process.env.ENV_NAME ||
    !segment.test(r.id) ||
    !segment.test(r.version) ||
    !segment.test(r.model) ||
    !digest.test(r.sha256) ||
    !Number.isSafeInteger(r.versionCode) ||
    r.versionCode < 1 ||
    r.versionCode > 2147483647 ||
    !Number.isSafeInteger(r.sizeBytes) ||
    r.sizeBytes < 1 ||
    r.sizeBytes > APP_MAX_BYTES
  )
    return false;
  const sig = Buffer.from(r.signature, 'base64');
  if (sig.length !== 256 || sig.toString('base64') !== r.signature) return false;
  return appTrust().some((t) => {
    if (
      t.keyId !== r.keyId ||
      t.applicationId !== r.applicationId ||
      t.certificateSha256 !== r.certificateSha256 ||
      !t.models.includes(r.model)
    )
      return false;
    try {
      const key = createPublicKey(t.publicKey);
      return (
        key.asymmetricKeyType === 'rsa' &&
        key.asymmetricKeyDetails?.modulusLength === 2048 &&
        verify('sha256', appReleasePayload(r), { key, padding: constants.RSA_PKCS1_PADDING }, sig)
      );
    } catch {
      return false;
    }
  });
}

export async function activeAppRelease(client: DbClient, sha256: string) {
  const environment = process.env.ENV_NAME;
  if (!environment) return null;
  const release = await client.otaAppRelease.findUnique({ where: { environment_sha256: { environment, sha256 } } });
  return release && verifyAppRelease(release) ? release : null;
}

export function matchesRelease(pkg: AppPackage, release: AppRelease) {
  return (
    pkg.packageType === 'APP' &&
    pkg.status === 'VERIFIED' &&
    pkg.policyVersion === APP_POLICY &&
    !!pkg.objectVersion &&
    pkg.objectVersion !== 'null' &&
    pkg.releaseId === release.id &&
    pkg.signature === release.signature &&
    pkg.signingKeyId === release.keyId &&
    pkg.model === release.model &&
    pkg.applicationId === release.applicationId &&
    pkg.version === release.version &&
    pkg.versionCode === release.versionCode &&
    pkg.sha256 === release.sha256 &&
    pkg.sizeBytes === BigInt(release.sizeBytes)
  );
}

// New packages are bound to a successful upload of the same immutable object.
// Older packages still require their original release and may be revoked.
export const DIRECT_APP_POLICY = 'FDP-OTA-APK-v1';
export const TEST_APP_POLICY = 'FDP-OTA-APK-test-debug-v1';
export function matchesDirectUpload(pkg: AppPackage, upload: AppUpload) {
  return (
    (pkg.policyVersion === DIRECT_APP_POLICY ||
      (pkg.policyVersion === TEST_APP_POLICY && process.env.ENV_NAME === 'test')) &&
    pkg.packageType === 'APP' &&
    pkg.status === 'VERIFIED' &&
    pkg.releaseId === null &&
    pkg.signature === null &&
    digest.test(pkg.signingKeyId ?? '') &&
    !!pkg.applicationId &&
    !!pkg.version &&
    !!pkg.versionCode &&
    pkg.versionCode > 0 &&
    !!pkg.objectVersion &&
    pkg.objectVersion !== 'null' &&
    upload.status === 'SUCCEEDED' &&
    upload.packageId === pkg.id &&
    upload.id === pkg.id &&
    upload.releaseId === 'direct:' + upload.id &&
    upload.actorId === pkg.uploadedBy &&
    upload.s3Key === pkg.s3Key &&
    upload.objectVersion === pkg.objectVersion &&
    upload.model === pkg.model &&
    upload.sha256 === pkg.sha256 &&
    BigInt(upload.sizeBytes) === pkg.sizeBytes
  );
}

/** Authoritative check shared by campaign writes, dispatch, outbox and download. */
export async function approvedApp(client: DbClient, id: string) {
  const pkg = await client.firmwarePackage.findUnique({ where: { id } });
  if (!pkg || pkg.packageType !== 'APP' || pkg.status !== 'VERIFIED') return null;
  if (!pkg.releaseId) {
    if (pkg.policyVersion !== DIRECT_APP_POLICY && pkg.policyVersion !== TEST_APP_POLICY) return null;
    const upload = await client.otaAppUpload.findUnique({ where: { id: pkg.id } });
    return upload && matchesDirectUpload(pkg, upload) ? pkg : null;
  }
  const r = await activeAppRelease(client, pkg.sha256);
  return r && matchesRelease(pkg, r) ? pkg : null;
}
