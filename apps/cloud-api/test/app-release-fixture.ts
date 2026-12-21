import { randomUUID, generateKeyPairSync, createHash, sign } from 'node:crypto';
import { APP_POLICY, appReleasePayload, type DbClient } from '@fdp/database';
import { vi } from 'vitest';

const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const policy = {
  keyId: 'unit',
  applicationId: 'example.test',
  certificateSha256: 'a'.repeat(64),
  publicKey: key.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
};
export function configureTestTrust(...models: string[]) {
  vi.stubEnv('ENV_NAME', 'unit');
  vi.stubEnv('OTA_APP_TRUST_JSON', JSON.stringify([{ ...policy, models }]));
}
export const hashBytes = (data: Buffer) => createHash('sha256').update(data).digest('hex');
export async function seedRelease(client: DbClient, model: string, version: string, bytes: Buffer) {
  const r = {
    environment: 'unit',
    id: randomUUID(),
    model,
    version,
    versionCode: 7,
    sizeBytes: bytes.length,
    sha256: hashBytes(bytes),
    keyId: policy.keyId,
    applicationId: policy.applicationId,
    certificateSha256: policy.certificateSha256,
  };
  const signature = sign('sha256', appReleasePayload(r), key.privateKey).toString('base64');
  return client.otaAppRelease.create({ data: { ...r, signature } });
}
export async function seedPackage(client: DbClient, model: string, status = 'VERIFIED') {
  const r = await seedRelease(client, model, '2.0.' + randomUUID().slice(0, 8), Buffer.from(randomUUID()));
  return client.firmwarePackage.create({
    data: {
      model,
      version: r.version,
      packageType: 'APP',
      sha256: r.sha256,
      sizeBytes: r.sizeBytes,
      signature: r.signature,
      status,
      s3Key: 'firmware-packages/' + model + '/APP/' + r.id,
      uploadedBy: 'test',
      objectVersion: 's3-1',
      applicationId: r.applicationId,
      versionCode: r.versionCode,
      releaseId: r.id,
      signingKeyId: r.keyId,
      policyVersion: APP_POLICY,
    },
  });
}
