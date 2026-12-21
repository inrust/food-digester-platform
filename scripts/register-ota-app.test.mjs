import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectApk, authorizeApp, registerApp, revokeApp } from './register-ota-app.mjs';
import { appReleasePayload, verifyAppRelease } from '../packages/database/src/ota-app-release.ts';

const certificateSha256 = 'a'.repeat(64);
const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const trust = {
  publicKey: key.publicKey.export({ format: 'pem', type: 'spki' }),
  models: ['TEST-1'],
  certificateSha256,
  applicationId: 'org.example.app',
  keyId: 'build',
};
const report =
  'Verified using v2 scheme (APK Signature Scheme v2): true\nSigner #1 certificate SHA-256 digest: ' +
  certificateSha256;
function tools(xml = '<manifest/>', verification = report) {
  return (tool, args) => {
    if (tool === 'apksigner') {
      assert.deepEqual(args.slice(0, 3), ['verify', '--verbose', '--print-certs']);
      return verification;
    }
    assert.equal(tool, 'apkanalyzer');
    return { print: xml, 'application-id': trust.applicationId, 'version-name': '5.0.60', 'version-code': '560' }[
      args[1]
    ];
  };
}
function sample(t) {
  const dir = mkdtempSync(join(tmpdir(), 'app-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const apk = join(dir, 'release.apk');
  writeFileSync(apk, 'fixture');
  return apk;
}
test('发布作业拒绝无有效 v2+ 签名、多签、分包、测试或调试包', (t) => {
  const file = sample(t);
  for (const xml of [
    '<manifest split="abi"/>',
    '<manifest><uses-split /></manifest>',
    '<manifest android:isSplitRequired="true"/>',
    '<manifest android:debuggable="true"/>',
    '<manifest android:testOnly="true"/>',
  ]) {
    assert.throws(() => inspectApk(file, tools(xml)), /STANDALONE_RELEASE_REQUIRED/);
  }
  for (const invalid of [report.replace('true', 'false'), report + '\n' + report, ''])
    assert.throws(() => inspectApk(file, tools(undefined, invalid)), /SIGNER_REQUIRED/);
});
test('受控作业登记幂等，证书、应用、环境、型号或授权状态变化均拒绝', async (t) => {
  process.env.ENV_NAME = 'test';
  process.env.OTA_APP_TRUST_JSON = JSON.stringify([trust]);
  const data = inspectApk(sample(t), tools());
  assert.deepEqual(data, {
    applicationId: trust.applicationId,
    certificateSha256,
    version: '5.0.60',
    versionCode: 560,
    sizeBytes: 7,
    sha256: createHash('sha256').update('fixture').digest('hex'),
  });
  const authorize = (change = {}, model = 'TEST-1') =>
    authorizeApp({ ...data, ...change }, model, 'build', key.privateKey);
  const release = authorize();
  assert.equal(verifyAppRelease(release), true);
  assert.throws(() => authorize({ certificateSha256: 'b'.repeat(64) }), /UNTRUSTED/);
  assert.throws(() => authorize({ applicationId: 'other.app' }), /UNTRUSTED/);
  assert.throws(() => authorize({}, 'TEST-2'), /UNTRUSTED/);
  let saved = null;
  const client = {
    otaAppRelease: {
      findUnique: async () => saved,
      create: async ({ data }) => {
        saved = data;
        return saved;
      },
    },
  };
  assert.equal(await registerApp(client, release), release.id);
  assert.equal(await registerApp(client, authorize()), release.id);
  await assert.rejects(registerApp(client, authorize({ versionCode: 561 })), /REGISTRATION_CONFLICT/);
  saved = { ...saved, revokedAt: new Date() };
  await assert.rejects(registerApp(client, authorize()), /REGISTRATION_CONFLICT/);
  process.env.ENV_NAME = 'other';
  assert.equal(verifyAppRelease(release), false);
});
test('撤销操作仅处理当前环境的有效版本', async () => {
  process.env.ENV_NAME = 'isolated';
  const client = {
    otaAppRelease: {
      updateMany: async ({ where, data }) => {
        assert.deepEqual(where, { id: 'release', environment: 'isolated', revokedAt: null });
        assert.ok(data.revokedAt instanceof Date);
        return { count: 1 };
      },
    },
  };
  await revokeApp(client, 'release');
  await assert.rejects(
    revokeApp({ otaAppRelease: { updateMany: async () => ({ count: 0 }) } }, 'missing'),
    /ACTIVE_RELEASE_NOT_FOUND/,
  );
});
test('固定向量与云端验签字段顺序一致', () => {
  const vector = JSON.parse(
    readFileSync(new URL('../contracts/security/fixtures/ota-signature-vector.json', import.meta.url), 'utf8'),
  );
  const fields = {
    id: 'fixture-app',
    environment: 'test',
    keyId: 'test-key',
    model: 'BNX-100',
    applicationId: 'org.example.app',
    version: '1.2.3',
    versionCode: 123,
    sizeBytes: 4096,
    sha256: 'ab'.repeat(32),
    certificateSha256: 'cd'.repeat(32),
  };
  assert.equal(appReleasePayload(fields).toString(), vector.payload);
  process.env.ENV_NAME = 'test';
  process.env.OTA_APP_TRUST_JSON = JSON.stringify([
    { ...fields, publicKey: vector.publicKeyPem, models: [fields.model] },
  ]);
  assert.ok(verifyAppRelease({ ...fields, signature: vector.signature, revokedAt: null }));
});
