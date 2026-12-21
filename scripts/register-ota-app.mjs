/**
 * Protected build step. Usage and environment in docs/dev/OTA-APP.md.
 * No deployment or DB access without an explicit --register or --revoke option.
 */
import { createHash, createPrivateKey, randomUUID, sign, constants } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, copyFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  APP_MAX_BYTES,
  appReleasePayload,
  verifyAppRelease,
  createPrismaClient,
} from '../packages/database/src/index.ts';

function android(tool, args) {
  // Android executables must not inherit publishing credentials.
  const { PATH, HOME, JAVA_HOME, ANDROID_HOME } = process.env;
  return execFileSync(tool, args, {
    env: { PATH, HOME, JAVA_HOME, ANDROID_HOME },
    encoding: 'utf8',
    timeout: 90000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
export function inspectApk(path, run = android) {
  if (!/\.apk$/i.test(path) || statSync(path).size > APP_MAX_BYTES) throw Error('INVALID_APK');
  const dir = mkdtempSync(join(tmpdir(), 'ota-release-'));
  try {
    const apk = join(dir, 'application.apk');
    copyFileSync(path, apk);
    const sizeBytes = statSync(apk).size;
    if (!sizeBytes || sizeBytes > APP_MAX_BYTES) throw Error('INVALID_SIZE');
    const report = run('apksigner', ['verify', '--verbose', '--print-certs', apk]);
    const certs = Array.from(report.matchAll(/^Signer #\d+ certificate SHA-256 digest:\s*([0-9a-f]{64})\s*$/gim));
    if (certs.length !== 1 || !/^Verified using v(?:2|3|3\.1) scheme .*: true$/m.test(report))
      throw Error('SIGNER_REQUIRED');
    const manifest = (arg) => run('apkanalyzer', ['manifest', arg, apk]);
    const xml = manifest('print');
    if (
      !/<manifest\b/.test(xml) ||
      /\s(?:android:)?(?:split|configForSplit|requiredSplitTypes)\s*=|\sandroid:(?:isSplitRequired|isFeatureSplit|debuggable|testOnly)\s*=\s*["']true["']|<uses-split\b|com\.android\.vending\.splits\.required/i.test(
        xml,
      )
    )
      throw Error('STANDALONE_RELEASE_REQUIRED');
    return {
      applicationId: manifest('application-id'),
      version: manifest('version-name'),
      versionCode: Number(manifest('version-code')),
      certificateSha256: certs[0][1].toLowerCase(),
      sizeBytes,
      sha256: createHash('sha256').update(readFileSync(apk)).digest('hex'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function authorizeApp(metadata, model, keyId, privateKey) {
  const record = {
    ...metadata,
    id: randomUUID(),
    model,
    keyId,
    environment: process.env.ENV_NAME,
    createdAt: new Date(),
    revokedAt: null,
  };
  const signature = sign('sha256', appReleasePayload(record), {
    key: privateKey,
    padding: constants.RSA_PKCS1_PADDING,
  }).toString('base64');
  const release = { ...record, signature };
  if (!verifyAppRelease(release)) throw Error('UNTRUSTED_APP_RELEASE');
  return release;
}

export async function registerApp(client, release) {
  if (!verifyAppRelease(release)) throw Error('UNTRUSTED_APP_RELEASE');
  const { environment, sha256 } = release;
  const existing = await client.otaAppRelease.findUnique({ where: { environment_sha256: { environment, sha256 } } });
  if (existing) {
    if (
      existing.model !== release.model ||
      existing.version !== release.version ||
      existing.applicationId !== release.applicationId ||
      existing.versionCode !== release.versionCode ||
      existing.sizeBytes !== release.sizeBytes ||
      existing.certificateSha256 !== release.certificateSha256 ||
      !verifyAppRelease(existing)
    )
      throw Error('REGISTRATION_CONFLICT');
    return existing.id;
  }
  return (await client.otaAppRelease.create({ data: release })).id;
}

export async function revokeApp(client, id) {
  const environment = process.env.ENV_NAME;
  if (!environment || !id) throw Error('ID_AND_ENV_REQUIRED');
  const { count } = await client.otaAppRelease.updateMany({
    where: { id, environment, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (count !== 1) throw Error('ACTIVE_RELEASE_NOT_FOUND');
}
async function main([file, model, mode, ...extra]) {
  if (file === '--revoke' && model && !mode) {
    if (!process.env.OTA_REGISTRY_DATABASE_URL) throw Error('REGISTRY_REQUIRED');
    const client = createPrismaClient(process.env.OTA_REGISTRY_DATABASE_URL);
    try {
      await revokeApp(client, model);
      console.log('APP_RELEASE_REVOKED');
    } finally {
      await client.$disconnect();
    }
    return;
  }
  if (!file || extra.length || !['--inspect', '--check', '--register'].includes(mode)) throw Error('USAGE');
  const metadata = inspectApk(file);
  if (mode === '--inspect') {
    console.log(JSON.stringify(metadata));
    return;
  }
  const key = createPrivateKey({
    key: readFileSync(process.env.OTA_PRIVATE_KEY_FILE),
    passphrase: process.env.OTA_KEY_PASSPHRASE,
    format: 'pem',
  });
  const release = authorizeApp(metadata, model, process.env.OTA_APP_KEY_ID, key);
  if (mode === '--check') {
    console.log('APP_RELEASE_VALID');
    return;
  }
  if (!process.env.OTA_REGISTRY_DATABASE_URL) throw Error('REGISTRY_REQUIRED');
  const client = createPrismaClient(process.env.OTA_REGISTRY_DATABASE_URL);
  try {
    console.log(JSON.stringify({ releaseId: await registerApp(client, release), model, version: metadata.version }));
  } finally {
    await client.$disconnect();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(/^[A-Z_]+$/.test(e.message) ? e.message : 'APK_VERIFY_OR_REGISTER_FAILED');
    process.exitCode = 1;
  });
}
