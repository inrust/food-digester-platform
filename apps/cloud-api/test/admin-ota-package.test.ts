import { randomUUID } from 'node:crypto';
import { approvedApp } from '@fdp/database';
import { apkFixture } from './apk-fixture.js';
import { afterAll, beforeAll, test, expect, vi } from 'vitest';
import type { ActorContext } from '@fdp/auth';
import type { AdminHttpRequest, AdminOtaPackageHandlerDeps, FirmwareUploadSessionView } from '../src/index.js';
import {
  createAdminOtaPackageHandlers,
  verifyNextAppUpload,
  ADMIN_OTA_PACKAGE_ERROR_HTTP_STATUS,
} from '../src/index.js';
import { configureTestTrust, seedRelease, hashBytes, seedPackage } from './app-release-fixture.js';
import { assertOpenApiResponse } from './openapi-response.js';
import { createTestDb } from './helpers.js';

const model = 'BNX-100';
const operator: ActorContext = {
  actorId: 'operator-a',
  actorType: 'platform',
  username: 'op',
  customerId: null,
  roles: ['PlatformOperator'],
  tokenUse: 'access',
};
const auditor: ActorContext = { ...operator, roles: ['Auditor'] };
const customer: ActorContext = { ...operator, roles: ['CustomerAdmin'], actorType: 'customer', customerId: 'c1' };
const req = (options: Partial<AdminHttpRequest> = {}): AdminHttpRequest => ({
  headers: {},
  actor: operator,
  requestId: randomUUID(),
  ...options,
});
let db: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  configureTestTrust(model);
  db = await createTestDb();
}, 60000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await db.prisma.$disconnect();
  await db.pg.close();
});

async function fixture() {
  let clock = Date.parse('2026-12-21T02:00:00Z');
  const bytes = Buffer.from('app ' + randomUUID());
  const r = await seedRelease(db.prisma, model, randomUUID(), bytes);
  const body = { model, sizeBytes: r.sizeBytes, sha256: r.sha256, requestId: randomUUID() };
  const storage = {
    statObject: vi.fn(async (): Promise<{ sizeBytes: number; objectVersion: string } | null> => ({
      sizeBytes: bytes.length,
      objectVersion: 'v1',
    })),
    computeSha256: vi.fn(async (_key: string, _version: string): Promise<string | null> => hashBytes(bytes)),
  };
  const signUpload = vi.fn(({ key }: { key: string }) => 'https://local.test/' + key);
  const deps: AdminOtaPackageHandlerDeps = {
    client: db.prisma,
    now: () => new Date(clock),
    storage,
    uploadUrlSigner: { signUpload },
  };
  const h = createAdminOtaPackageHandlers(deps);
  const create = async (input = body) => {
    const result = await h.createUploadSession(req({ body: input }));
    expect(result.status).toBe(201);
    assertOpenApiResponse('createFirmwareUpload', 201, result.body);
    return (result.body as { data: FirmwareUploadSessionView }).data;
  };
  const complete = async (id: string, actor = operator) => h.completeUpload(req({ params: { sessionId: id }, actor }));
  const read = (id: string) => db.prisma.otaAppUpload.findUniqueOrThrow({ where: { id } });
  const submit = async (input = body) => {
    const { sessionId } = await create(input);
    const result = await complete(sessionId);
    expect(result.status).toBe(202);
    assertOpenApiResponse('completeFirmwareUpload', 202, result.body);
    return sessionId;
  };
  return {
    advance: (ms: number) => {
      clock += ms;
    },
    body,
    r,
    storage,
    signUpload,
    h,
    deps,
    create,
    complete,
    read,
    submit,
    work: () => verifyNextAppUpload(deps),
  };
}

test('数据库角色隔离，普通运行账号不可写发布记录，登记账号只能新增与撤销', async () => {
  const { pg } = db;
  await pg.exec(`CREATE ROLE app_api;
 CREATE ROLE fdp_ota_registrar;
 GRANT SELECT,INSERT,UPDATE ON ota_app_releases TO app_api;
 GRANT SELECT,INSERT,UPDATE (revoked_at) ON ota_app_releases TO fdp_ota_registrar;`);
  const query = `INSERT INTO ota_app_releases(id,environment,model,version,version_code,application_id,certificate_sha256,sha256,size_bytes,key_id,signature) VALUES ('acl','acl','acl','1',1,'test.app','zero','test',1,'unit','test')`;
  try {
    await pg.exec('SET ROLE app_api');
    await pg.exec('SELECT * FROM ota_app_releases');
    await expect(pg.exec(query)).rejects.toThrow(/row-level security/);
    await pg.exec('RESET ROLE; SET ROLE fdp_ota_registrar');
    await pg.exec(query);
    await expect(pg.exec("UPDATE ota_app_releases SET version='other' WHERE id='acl'")).rejects.toThrow(
      /permission denied/,
    );
    await pg.exec("UPDATE ota_app_releases SET revoked_at=now() WHERE id='acl'");
    await pg.exec("UPDATE ota_app_releases SET revoked_at=NULL WHERE id='acl'");
    const r = await pg.query<{ revoked_at: Date }>("SELECT revoked_at FROM ota_app_releases WHERE id='acl'");
    expect(r.rows[0].revoked_at).toBeTruthy();
  } finally {
    await pg.exec('RESET ROLE');
  }
  const actions = await db.prisma.auditLog.findMany({ where: { objectType: 'ota_app_release', objectId: 'acl' } });
  expect(actions.map((a) => a.action).sort()).toEqual(['ota.release.register', 'ota.release.revoke']);
});
test('角色、会话归属和只读权限', async () => {
  const f = await fixture();
  for (const actor of [undefined, customer, auditor]) {
    const status = actor ? 403 : 401;
    expect((await f.h.createUploadSession(req({ actor, body: f.body }))).status).toBe(status);
    expect((await f.h.listUploads(req({ actor }))).status).toBe(status);
  }
  const s = await f.create();
  const other = { ...operator, actorId: 'another' };
  expect((await f.complete(s.sessionId, other)).status).toBe(404);
  expect((await f.h.listUploads(req({ actor: other, query: { sessionId: s.sessionId } }))).status).toBe(404);
  expect((await f.h.listPackages(req({ actor: customer }))).status).toBe(403);
  expect((await f.h.listPackages(req({ actor: auditor }))).status).toBe(200);
});

test('拒绝旧字段、非法大小或型号，未签发直传地址', async () => {
  const f = await fixture();
  for (const change of [
    { signature: 'abc' },
    { packageType: 'FIRMWARE' },
    { packageType: 'APP' },
    { version: 'forged' },
    { model: '../a' },
    { model: '..' },
    { model: '.' },
    { model: 'BNX-200' },
    { sha256: 'bad' },
    { sizeBytes: 0 },
    { sizeBytes: 1 },
    { sizeBytes: 536870913 },
    { requestId: '' },
  ]) {
    expect((await f.h.createUploadSession(req({ body: { ...f.body, ...change } }))).status).toBe(400);
  }
  expect(f.signUpload).not.toHaveBeenCalled();
});

test('签名覆盖环境、型号、版本、应用、证书及摘要。未授权的记录不允许上传', async () => {
  const f = await fixture();
  for (const data of [
    { version: '5.0.61' },
    { versionCode: 42 },
    { keyId: 'unknown' },
    { certificateSha256: '0'.repeat(64) },
    { applicationId: 'other.app' },
    { signature: 'bad' },
  ]) {
    const where = { id: f.r.id };
    await db.prisma.otaAppRelease.update({ where, data });
    expect((await f.h.createUploadSession(req({ body: f.body }))).status).toBe(400);
    await db.prisma.otaAppRelease.update({ where, data: { ...f.r } });
  }
});

test('同型号同版本不同摘要拒绝覆盖，正式记录及对象版本保持不变', async () => {
  const f = await fixture();
  const pkg = await db.prisma.firmwarePackage.create({
    data: {
      model,
      version: f.r.version,
      packageType: 'APP',
      sha256: hashBytes(Buffer.from(randomUUID())),
      sizeBytes: 42,
      s3Key: 'historical',
      objectVersion: 'preserve',
      uploadedBy: 'legacy',
      status: 'VERIFIED',
    },
  });
  expect((await f.h.createUploadSession(req({ body: f.body }))).status).toBe(409);
  expect(f.signUpload).not.toHaveBeenCalled();
  expect(await db.prisma.firmwarePackage.findUnique({ where: { id: pkg.id } })).toEqual(pkg);
});
test('短期地址、幂等会话、跨制品复用请求标识冲突及过期处理', async () => {
  const f = await fixture(),
    s = await f.create();
  expect((await f.create()).sessionId).toBe(s.sessionId);
  expect(s.uploadUrl).toContain('/APP/');
  expect(Date.parse(s.expiresAt) - f.deps.now!().getTime()).toBe(900000);
  const other = await fixture();
  expect((await f.h.createUploadSession(req({ body: { ...other.body, requestId: f.body.requestId } }))).status).toBe(
    409,
  );
  f.advance(901000);
  expect((await f.create()).uploadUrl).toBeNull();
  expect((await f.complete(s.sessionId)).body).toMatchObject({ data: { status: 'EXPIRED' } });
  expect((await f.create({ ...f.body, requestId: randomUUID() })).sessionId).not.toBe(s.sessionId);
});

test('对象不存在、无版本、大小变化和存储错误均不能入库', async () => {
  const f = await fixture(),
    s = await f.create();
  f.storage.statObject
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ objectVersion: 'null', sizeBytes: f.r.sizeBytes })
    .mockRejectedValueOnce(Error('arn:aws:sensitive'))
    .mockResolvedValueOnce({ objectVersion: 'v2', sizeBytes: 0 });
  expect((await f.complete(s.sessionId)).status).toBe(400);
  expect((await f.complete(s.sessionId)).status).toBe(400);
  const failed = await f.complete(s.sessionId);
  expect(failed.status).toBe(500);
  expect(JSON.stringify(failed.body)).not.toContain('arn:aws');
  expect((await f.complete(s.sessionId)).body).toMatchObject({
    data: { status: 'FAILED', failure: 'APP_SIZE_MISMATCH' },
  });
  expect(await f.work()).toBe(false);
});

test('内容不符时不占正式版本号，重新提交同一版本可成功', async () => {
  const f = await fixture(),
    id = await f.submit();
  f.storage.computeSha256.mockResolvedValueOnce('b'.repeat(64));
  await f.work();
  expect((await f.read(id)).failure).toBe('APP_HASH_MISMATCH');
  expect(await db.prisma.firmwarePackage.count({ where: { sha256: f.body.sha256 } })).toBe(0);
  const retry = await f.submit({ ...f.body, requestId: randomUUID() });
  await f.work();
  expect((await f.read(retry)).status).toBe('SUCCEEDED');
});

test('异步任务异常后复验原版本，租约被回收时只提交一次', async () => {
  const f = await fixture(),
    id = await f.submit();
  f.storage.computeSha256.mockRejectedValueOnce(Error('aws internal'));
  await f.work();
  expect((await f.read(id)).failure).toBe('APP_VERIFY_ERROR');
  await f.complete(id);
  await db.prisma.otaAppUpload.update({
    where: { id },
    data: { leaseUntil: new Date(f.deps.now!().getTime() + 60000), leaseToken: 'old' },
  });
  expect(await f.work()).toBe(false);
  f.advance(61000);
  await Promise.all([f.work(), f.work()]);
  expect((await f.read(id)).status).toBe('SUCCEEDED');
  expect(f.storage.statObject).toHaveBeenCalledTimes(1);
});

test('发布记录在提交后被撤销，复验拒绝', async () => {
  const f = await fixture(),
    id = await f.submit();
  await db.prisma.otaAppRelease.update({ where: { id: f.r.id }, data: { revokedAt: new Date() } });
  await f.work();
  expect((await f.read(id)).failure).toBe('APP_RELEASE_UNAVAILABLE');
});

test('扫描发现感染拒绝入库', async () => {
  const f = await fixture(),
    id = await f.submit();
  await verifyNextAppUpload({ ...f.deps, malwareScanner: { scan: async () => 'INFECTED' } });
  expect((await f.read(id)).failure).toBe('APP_REJECTED');
});

test('并发提交同一包仅一条记录，重放不重复下发，不返回签名材料', async () => {
  const f = await fixture();
  const ids = await Promise.all([f.submit(), f.submit({ ...f.body, requestId: randomUUID() })]);
  const progress = await f.h.listUploads(req({ query: { sessionId: ids[0] } }));
  assertOpenApiResponse('listAppUploads', 200, progress.body);
  expect(await db.prisma.firmwarePackage.count({ where: { sha256: f.r.sha256 } })).toBe(0);
  await f.work();
  await f.work();
  const row = await f.read(ids[0]);
  expect(row.packageId).toBeTruthy();
  expect((await f.read(ids[1])).packageId).toBe(row.packageId);
  expect(await db.prisma.firmwarePackage.count({ where: { sha256: f.r.sha256 } })).toBe(1);
  expect((await f.complete(ids[0])).body).toMatchObject({ data: { status: 'SUCCEEDED' } });
  expect((await f.create({ ...f.body, requestId: randomUUID() })).uploadUrl).toBeNull();
  expect(f.storage.computeSha256.mock.calls[0][1]).toBe('v1');
  const detail = await f.h.getPackage(req({ params: { packageId: row.packageId! } }));
  assertOpenApiResponse('getFirmwarePackage', 200, detail.body);
  expect(detail.body).toMatchObject({
    data: { packageType: 'APP', publishable: true, versionCode: 7, uploadedBy: operator.actorId },
  });
  const audits = await db.prisma.auditLog.findMany({ where: { objectId: row.packageId! } });
  expect(audits.length).toBeGreaterThan(0);
  expect(JSON.stringify({ detail, audits })).not.toContain(f.r.signature);
  expect(await db.prisma.otaCampaign.count({ where: { packageId: row.packageId! } })).toBe(0);
});

test('历史 FIRMWARE 仍可查询，但始终不可发布，旧会话不可继续使用', async () => {
  const f = await fixture(),
    pkg = await seedPackage(db.prisma, model);
  await db.prisma.firmwarePackage.update({ where: { id: pkg.id }, data: { packageType: 'FIRMWARE' } });
  const page = await f.h.listPackages(
    req({ query: { packageType: 'FIRMWARE', model, status: 'VERIFIED', limit: '1' } }),
  );
  assertOpenApiResponse('listFirmwarePackages', 200, page.body);
  expect(page.body).toMatchObject({ data: [{ packageId: pkg.id, publishable: false }] });
  expect((await f.complete(pkg.id)).status).toBe(404);
  expect((await f.h.getPackage(req({ params: { packageId: 'missing' } }))).status).toBe(404);
});
test('错误映射与 CT-05 一致', () =>
  expect(ADMIN_OTA_PACKAGE_ERROR_HTTP_STATUS).toEqual({ VALIDATION_FAILED: 400, NOT_FOUND: 404, CONFLICT: 409 }));

function direct(bytes: Buffer, target = 'manual-100') {
  const body = { model: target, requestId: randomUUID(), sizeBytes: bytes.length, sha256: hashBytes(bytes) };
  const deps: AdminOtaPackageHandlerDeps = {
    client: db.prisma,
    uploadUrlSigner: { signUpload: ({ key }) => 'https://local.test/' + key },
    storage: {
      statObject: async () => ({ sizeBytes: bytes.length, objectVersion: 's3-fixed' }),
      computeSha256: async (_key, version, consume) => {
        expect(version).toBe('s3-fixed');
        await consume!(bytes);
        return hashBytes(bytes);
      },
    },
  };
  const h = createAdminOtaPackageHandlers(deps);
  async function create() {
    const response = await h.createUploadSession(req({ body }));
    expect(response.status).toBe(201);
    assertOpenApiResponse('createFirmwareUpload', 201, response.body);
    return (response.body as { data: FirmwareUploadSessionView }).data;
  }
  async function upload() {
    const session = await create();
    expect(session).toMatchObject({ status: 'WAITING', applicationId: null, version: null, versionCode: null });
    const params = { sessionId: session.sessionId };
    expect((await h.completeUpload(req({ params }))).status).toBe(202);
    expect(await verifyNextAppUpload(deps)).toBe(true);
    const result = await h.listUploads(req({ query: params }));
    assertOpenApiResponse('listAppUploads', 200, result.body);
    return (
      result.body as { data: { sessions: { status: string; packageId: string | null; failure: string | null }[] } }
    ).data.sessions[0];
  }
  return { body, h, create, upload };
}

test('无登记也可手填新型号，从 APK 取版本并复用同一对象，拒绝冲突或失去上传凭据的包', async () => {
  const bytes = apkFixture('5.0.63');
  const f = direct(bytes);
  expect(await db.prisma.otaAppRelease.findFirst({ where: { sha256: f.body.sha256 } })).toBeNull();
  const row = await f.upload();
  expect(row).toMatchObject({
    status: 'SUCCEEDED',
    version: '5.0.63',
    applicationId: 'example.test',
    versionCode: 7,
    debuggable: false,
  });
  const id = row.packageId!;
  const pkg = await approvedApp(db.prisma, id);
  expect(pkg).toMatchObject({
    model: 'manual-100',
    signature: null,
    releaseId: null,
    objectVersion: 's3-fixed',
    status: 'VERIFIED',
  });
  expect(await db.prisma.otaCampaign.count({ where: { packageId: id } })).toBe(0);
  expect(await db.prisma.otaAppRelease.findFirst({ where: { sha256: f.body.sha256 } })).toBeNull();
  expect(await direct(bytes).create()).toMatchObject({
    status: 'SUCCEEDED',
    packageId: id,
    uploadUrl: null,
    version: '5.0.63',
  });
  expect(
    (await f.h.createUploadSession(req({ body: { ...f.body, model: 'other', requestId: randomUUID() } }))).status,
  ).toBe(409);
  expect(await direct(apkFixture('5.0.63', '', 'changed')).upload()).toMatchObject({
    status: 'FAILED',
    failure: 'APP_VERSION_CONFLICT',
  });
  const query = { model: 'manual-100', packageType: 'APP' };
  const page = await f.h.listPackages(req({ query }));
  assertOpenApiResponse('listFirmwarePackages', 200, page.body);
  expect(page.body).toMatchObject({ data: [{ packageId: id, publishable: true }] });
  await db.prisma.otaAppUpload.update({ where: { id }, data: { objectVersion: 'other' } });
  expect(await approvedApp(db.prisma, id)).toBeNull();
  expect((await f.h.getPackage(req({ params: { packageId: id } }))).body).toMatchObject({
    data: { publishable: false },
  });
});

test('拒绝伪 APK、改写后重算 SHA 的 APK、拆分和非测试环境调试包，不占版本号', async () => {
  const altered = apkFixture('5.0.64');
  altered[0] ^= 1;
  for (const [bytes, reason] of [
    [Buffer.from('abc'), 'APP_INVALID_APK'],
    [altered, 'APP_INVALID_SIGNATURE'],
    [apkFixture('5.0.64', 'isSplitRequired'), 'APP_STANDALONE_REQUIRED'],
    [apkFixture('5.0.64', 'testOnly'), 'APP_STANDALONE_REQUIRED'],
    [apkFixture('5.0.64', 'debuggable'), 'APP_DEBUGGABLE'],
    [apkFixture('../v'), 'APP_INVALID_APK'],
  ] as const) {
    const row = await direct(bytes).upload();
    expect(row).toMatchObject({ status: 'FAILED', failure: reason, packageId: null });
  }
  expect(await db.prisma.firmwarePackage.count({ where: { version: '5.0.64' } })).toBe(0);
});
