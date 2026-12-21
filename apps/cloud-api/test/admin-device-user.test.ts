// CP-08 / CP-09 management API acceptance against PostgreSQL (PGlite).
import { applyDeviceUserCutover, previewDeviceUserCutover } from '@fdp/database';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, test } from 'vitest';
import { rejects } from 'node:assert/strict';
import { assert } from 'vitest';
import type { PrismaClient } from '@fdp/database';
import type { ActorContext } from '@fdp/auth';
import {
  ADMIN_DEVICE_USER_ERROR_HTTP_STATUS,
  createAdminDeviceUserHandlers,
  listDeviceUsersForSync,
} from '../src/index.js';
import type { AdminHttpRequest } from '../src/index.js';
import { assignDevice } from '../src/admin/device-assignment/service.js';
import { createTestDb } from './helpers.js';
import { assertOpenApiResponse } from './openapi-response.js';

let pg: Awaited<ReturnType<typeof createTestDb>>['pg'];
let prisma: InstanceType<typeof PrismaClient>;

const NOW = new Date('2026-08-29T12:00:00Z');
const now = () => NOW;

const superAdmin: ActorContext = {
  actorId: 'admin-1',
  username: 'admin',
  actorType: 'platform',
  roles: ['PlatformSuperAdmin'],
  customerId: null,
  tokenUse: 'access',
};
const operator: ActorContext = { ...superAdmin, actorId: 'op-1', roles: ['PlatformOperator'] };
const auditor: ActorContext = { ...superAdmin, actorId: 'au-1', roles: ['Auditor'] };

beforeAll(async () => {
  ({ pg, prisma } = await createTestDb());
}, 60_000);

afterAll(async () => {
  await prisma.$disconnect();
  await pg.close();
});

function handlers() {
  return createAdminDeviceUserHandlers({ client: prisma, now });
}

function req(actor: ActorContext | undefined, options: Partial<AdminHttpRequest> = {}): AdminHttpRequest {
  return {
    actor,
    headers: {},
    requestId: `req-${Math.random().toString(36).slice(2)}`,
    ...options,
  };
}

function writeReq(actor: ActorContext, version: number, options: Partial<AdminHttpRequest> = {}): AdminHttpRequest {
  return req(actor, { ...options, headers: { 'If-Match': String(version) } });
}

type DataBody = { data: Record<string, unknown>; meta: Record<string, unknown> };
type ListBody = { data: Record<string, unknown>[]; meta: Record<string, unknown> };

const DEVICE_PASSWORD = 'device-local-password';
const DEVICE_USER_PHC =
  '$argon2id$v=19$m=32768,t=3,p=1$AAECAwQFBgcICQoLDA0ODw$u+TOcl2LGub4w/cLIdrGdoG/cbU//EuAXDXm+qRHfqs';

let seq = 0;
async function plantCustomer() {
  seq += 1;
  const customer = await prisma.customer.create({ data: { name: `Customer DU ${seq}` } });
  return customer.id;
}

async function plantDevice(customerId: string | null, options: { lifecycle?: string; siteId?: string } = {}) {
  seq += 1;
  const deviceId = `dev-du-${seq}`;
  await prisma.device.create({
    data: {
      id: deviceId,
      serialNumber: `SN-DU-${seq}`,
      model: 'BNX-100',
      hardwareVersion: 'HW1.0',
      manufacturer: 'Hiddenjoy',
      manufactureDate: new Date('2026-01-01T00:00:00Z'),
      lifecycleStatus: options.lifecycle ?? 'Active',
      customerId,
      ...(options.siteId ? { siteId: options.siteId } : {}),
    },
  });
  return deviceId;
}

describe('Region/Subregion/Device 权威拓扑筛选', () => {
  test('仅匹配具有目标设备 ACTIVE 分配的设备操作员', async () => {
    const h = handlers();
    const customerId = await plantCustomer();
    const site = await prisma.site.create({
      data: { customerId, name: 'DU Site', region: 'Region-DU', subregion: 'Sub-DU', timezone: 'Asia/Shanghai' },
    });
    const matchingDevice = await plantDevice(customerId, { siteId: site.id });
    const otherDevice = await plantDevice(customerId);
    const matchingUser = await legacyUser(customerId, 'matching', [matchingDevice]);
    await legacyUser(customerId, 'other', [otherDevice]);
    for (const query of [
      { region: 'Region-DU' },
      { subregion: 'Sub-DU' },
      { deviceId: matchingDevice },
      { region: 'Region-DU', subregion: 'Sub-DU', deviceId: matchingDevice },
    ]) {
      const response = await h.list(req(superAdmin, { query }));
      assert.equal(response.status, 200);
      assert.deepEqual(
        (response.body as ListBody).data.map((row) => row.deviceUserId),
        [matchingUser.deviceUserId],
      );
    }
    const conjunctiveMiss = await h.list(
      req(superAdmin, {
        query: { region: 'Other-Region', subregion: 'Sub-DU', deviceId: matchingDevice },
      }),
    );
    assert.equal(conjunctiveMiss.status, 200);
    assert.deepEqual((conjunctiveMiss.body as ListBody).data, []);
  });
});

async function legacyUser(customerId: string, username: string, deviceIds: string[], displayName?: string) {
  const user = await prisma.deviceUser.create({
    data: { customerId, username, displayName: displayName ?? null, passwordHash: DEVICE_USER_PHC },
  });
  for (const deviceId of deviceIds)
    await prisma.deviceUserAssignment.create({ data: { deviceId, customerId, deviceUserId: user.id } });
  return { deviceUserId: user.id };
}

async function fixedDevice(customerId: string) {
  const site = await prisma.site.create({
    data: { customerId, name: 'Fixed' + seq, region: 'CN', subregion: 'Shanghai' },
  });
  const deviceId = await plantDevice(customerId, { siteId: site.id });
  await prisma.deviceAssignment.create({
    data: { deviceId, customerId, siteId: site.id, assignedAt: NOW, assignedBy: 'admin' },
  });
  await prisma.device.update({ where: { id: deviceId }, data: { deviceUserState: 'NOT_READY' } });
  const users = await prisma.deviceUser.findMany({ where: { fixedDeviceId: deviceId }, orderBy: { username: 'asc' } });
  assert.deepEqual(
    users.map((u) => u.username),
    ['admin', 'operator'],
  );
  return { deviceId, params: { deviceUserId: users[0]!.id }, query: { scopeDeviceId: deviceId }, users };
}

test('CP-08 only scoped password writes survive, including for platform administrators', async () => {
  const h = handlers();
  const customerId = await plantCustomer();
  const { params, query, users, deviceId } = await fixedDevice(customerId);
  const peer = await fixedDevice(customerId);
  const body = { password: DEVICE_PASSWORD, reason: '首次设置' };
  const valid = { params, query, body };
  for (const actor of [
    auditor,
    operator,
    { ...superAdmin, actorType: 'customer' as const, customerId, roles: ['CustomerViewer'] as const },
  ]) {
    assert.equal((await h.update(writeReq(actor, 1, valid))).status, 403);
  }
  assert.equal((await h.update(req(undefined, valid))).status, 401);
  const foreign: ActorContext = {
    ...superAdmin,
    actorType: 'customer',
    customerId: await plantCustomer(),
    roles: ['CustomerAdmin'],
  };
  assert.equal((await h.update(writeReq(foreign, 1, valid))).status, 404);
  assert.equal((await h.update(writeReq(superAdmin, 1, { ...valid, query: peer.query }))).status, 404);
  assert.equal((await h.update(writeReq(superAdmin, 1, { params, body }))).status, 400);
  assert.equal((await h.update(req(superAdmin, valid))).status, 400);
  for (const patch of [
    { role: 'operator' },
    { username: 'other' },
    { displayName: 'other' },
    { passwordHash: DEVICE_USER_PHC },
    { verifierSalt: 'x' },
    { deviceId: peer.deviceId },
    { password: ' ' },
    { reason: '' },
  ]) {
    assert.equal((await h.update(writeReq(superAdmin, 1, { params, query, body: { ...body, ...patch } }))).status, 400);
  }
  for (const scope of [query, {}]) {
    assert.equal(
      (
        await h.create(
          req(superAdmin, { query: scope, body: { username: 'admin', customerId, password: DEVICE_PASSWORD } }),
        )
      ).status,
      409,
    );
    for (const action of [h.assign, h.revoke, h.disable]) {
      const fields = action === h.disable ? {} : { deviceIds: [peer.deviceId] };
      assert.equal(
        (await action(writeReq(superAdmin, 1, { query: scope, params, body: { ...fields, reason: 'test' } }))).status,
        409,
      );
    }
  }
  const eligible = await h.list(req(superAdmin, { query: { ...query, eligible: 'true' } }));
  assert.deepEqual((eligible.body as ListBody).data, []);
  await rejects(
    prisma.deviceUserAssignment.create({
      data: { deviceId: peer.deviceId, deviceUserId: params.deviceUserId, customerId },
    }),
  );
  await rejects(prisma.deviceUser.create({ data: { customerId, fixedDeviceId: deviceId, username: 'third' } }));
  await rejects(prisma.deviceUser.create({ data: { customerId, fixedDeviceId: deviceId, username: 'admin' } }));
  assert.deepEqual(
    await prisma.deviceUser.findMany({ where: { fixedDeviceId: deviceId }, orderBy: { username: 'asc' } }),
    users,
  );
  await rejects(prisma.deviceUser.delete({ where: { id: params.deviceUserId } }));
  await rejects(prisma.deviceUser.update({ where: { id: params.deviceUserId }, data: { fixedDeviceId: null } }));
  const written = await h.update(writeReq(superAdmin, 1, valid));
  assert.equal(written.status, 200);
  assertOpenApiResponse('updateDeviceUser', 200, written.body);
  assert.equal((written.body as DataBody).data.passwordConfigured, true);
  assert.equal((await h.update(writeReq(superAdmin, 1, valid))).status, 409);
  const logs = await prisma.auditLog.findMany({ where: { objectId: params.deviceUserId } });
  assert.sameMembers(
    logs.map((l) => l.result),
    ['SUCCESS', 'FAILURE'],
  );
  assert.isTrue(
    logs.every((l) => l.actorId === superAdmin.actorId && JSON.stringify(l.beforeValue).includes(deviceId)),
  );
  assert.notInclude(JSON.stringify(logs), DEVICE_PASSWORD);
  assert.notInclude(JSON.stringify(logs), '$argon2id$');
  await prisma.device.update({ where: { id: deviceId }, data: { lifecycleStatus: 'Retired' } });
  assert.equal((await h.update(writeReq(superAdmin, 2, valid))).status, 409);
  assert.equal(await prisma.deviceUser.count({ where: { fixedDeviceId: deviceId, passwordHash: { not: null } } }), 0);
  assert.equal(await prisma.deviceUserAssignment.count({ where: { deviceId, status: 'ACTIVE' } }), 0);
});
test('CP-08 migration inventories conflicts, rolls back the batch and never resets rotated credentials', async () => {
  const customerId = await plantCustomer();
  const first = await plantDevice(customerId),
    second = await plantDevice(customerId);
  const { deviceUserId } = await legacyUser(customerId, 'Admin', [first, second]);
  const ids = [first, second].sort();
  const plan = await previewDeviceUserCutover(prisma, ids);
  assert.isTrue(plan.every((d) => d.legacy[0]?.shared && d.legacy[0]?.nameConflict));
  assert.notInclude(JSON.stringify(plan), DEVICE_USER_PHC);
  assert.equal(
    (
      await handlers().update(
        writeReq(superAdmin, 1, {
          params: { deviceUserId },
          query: { scopeDeviceId: first },
          body: { password: DEVICE_PASSWORD, reason: 'old' },
        }),
      )
    ).status,
    409,
  );
  await rejects(applyDeviceUserCutover(prisma, plan, [ids[0]!], 'reviewer'));
  assert.deepEqual(await previewDeviceUserCutover(prisma, ids), plan);
  const single = plan.filter((d) => d.id === first);
  await applyDeviceUserCutover(prisma, single, [first], 'reviewer');
  assert.lengthOf(await listDeviceUsersForSync({ client: prisma }, customerId, second), 1);
  assert.lengthOf(await listDeviceUsersForSync({ client: prisma }, customerId, first), 0);
  const read = () => prisma.deviceUser.findMany({ where: { fixedDeviceId: first }, orderBy: { id: 'asc' } });
  const pair = await read();
  assert.lengthOf(pair, 2);
  assert.isTrue(pair.every((u) => !u.passwordHash));
  await prisma.deviceUser.update({
    where: { id: pair[0]!.id },
    data: { passwordHash: DEVICE_USER_PHC, version: { increment: 1 } },
  });
  const rotated = await read();
  await applyDeviceUserCutover(prisma, single, [first], 'reviewer');
  assert.deepEqual(await read(), rotated);
  await rejects(applyDeviceUserCutover(prisma, plan, ids, 'reviewer'));
  assert.equal((await previewDeviceUserCutover(prisma, [second]))[0]!.deviceUserState, 'LEGACY');
});

describe('契约一致性', () => {
  const REST_DIR = new URL('../../../contracts/rest/', import.meta.url);
  const loadJson = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(name, REST_DIR)), 'utf8'));

  test('错误码与 CT-05 目录一致；DTO 与 OpenAPI 契约一致且脱敏', async () => {
    const catalog = new Map<string, number>(
      (loadJson('error-codes.json').errorCodes as { code: string; httpStatus: number }[]).map((e) => [
        e.code,
        e.httpStatus,
      ]),
    );
    for (const [code, status] of Object.entries(ADMIN_DEVICE_USER_ERROR_HTTP_STATUS)) {
      assert.equal(catalog.get(code), status, `${code} 与 CT-05 目录不一致`);
    }
    const api = loadJson('admin-device-user-api.json');
    assert.deepEqual(api.components.schemas.DeviceUserFields.properties.role.enum, ['admin', 'operator']);
  });

  test('admin/device-user 模块无任何 AWS 依赖', () => {
    const dir = fileURLToPath(new URL('../src/admin/device-user/', import.meta.url));
    for (const file of readdirSync(dir)) {
      const source = readFileSync(`${dir}/${file}`, 'utf8');
      assert.ok(!/@fdp\/aws-clients|@aws-sdk|aws-sdk/.test(source), `${file} 引用了 AWS 客户端`);
    }
  });
});

test('A/T04 R10 客户名称按已授权的持久化归属读取，与账号及设备分配独立', async () => {
  const h = handlers();
  const customerId = await plantCustomer();
  const foreignId = await plantCustomer();
  const customerName = '受控客户-设备服务';
  const displayName = '夜班操作账号';
  await prisma.customer.update({ where: { id: customerId }, data: { name: customerName } });

  const deviceId = await plantDevice(customerId);
  const params = await legacyUser(customerId, 't04-night', [deviceId], displayName);
  const { deviceUserId } = params;
  const foreignUser = await legacyUser(foreignId, 't04-foreign', []);
  const viewer: ActorContext = {
    ...superAdmin,
    actorType: 'customer',
    actorId: 't04-viewer',
    customerId,
    roles: ['CustomerViewer'],
  };
  const scopeList = await h.list(req(viewer, { query: { customerId: foreignId } }));
  assert.equal(scopeList.status, 200);
  assertOpenApiResponse('listDeviceUsers', 200, scopeList.body);
  const [row] = (scopeList.body as ListBody).data;
  assert.equal(row?.deviceUserId, deviceUserId);
  assert.equal(row?.customerName, customerName);
  assert.equal(row?.activeDeviceCount, 1);

  const detail = await h.detail(req(viewer, { params }));
  assert.equal(detail.status, 200);
  assertOpenApiResponse('getDeviceUser', 200, detail.body);
  const view = (detail.body as DataBody).data;
  assert.equal(view.customerId, customerId);
  assert.equal(view.customerName, customerName);
  assert.equal(view.displayName, displayName);
  assert.equal((view.assignments as { deviceId: string }[])[0]?.deviceId, deviceId);
  assert.equal((await h.detail(req(operator, { params }))).status, 403);
  const foreign = await h.detail(req(viewer, { params: { deviceUserId: foreignUser.deviceUserId as string } }));
  assert.equal(foreign.status, 404);
  assert.notProperty(foreign.body, 'data');

  await prisma.customer.update({ where: { id: customerId }, data: { name: '客户更名' } });
  const refreshed = await h.detail(req(superAdmin, { params }));
  assert.equal((refreshed.body as DataBody).data.customerName, '客户更名');
  const refreshedList = await h.list(req(superAdmin, { query: { customerId } }));
  assert.equal((refreshedList.body as ListBody).data[0]?.customerName, '客户更名');

  const legacyAccount = await prisma.deviceUser.create({ data: { customerId: foreignId, username: 't04-legacy' } });
  const legacyAccountView = await h.detail(req(superAdmin, { params: { deviceUserId: legacyAccount.id } }));
  assert.equal(legacyAccountView.status, 200);
  assertOpenApiResponse('getDeviceUser', 200, legacyAccountView.body);
  assert.equal((legacyAccountView.body as DataBody).data.displayName, null);
  assert.ok((legacyAccountView.body as DataBody).data.customerName);
  assert.deepEqual((legacyAccountView.body as DataBody).data.assignments, []);

  await prisma.customer.update({ where: { id: customerId }, data: { deletedAt: NOW } });
  const legacyDetail = await h.detail(req(superAdmin, { params }));
  const legacyList = await h.list(req(superAdmin, { query: { customerId } }));
  assertOpenApiResponse('getDeviceUser', 200, legacyDetail.body);
  assertOpenApiResponse('listDeviceUsers', 200, legacyList.body);
  assert.equal((legacyDetail.body as DataBody).data.customerName, null);
  assert.equal((legacyList.body as ListBody).data[0]?.customerName, null);
  assert.equal((legacyDetail.body as DataBody).data.customerId, customerId);
});

test('CP-09 改密后旧版确认不能充当新版交付，时间相同时按版本判断通知和快照', async () => {
  const h = handlers();
  const customerId = await plantCustomer();
  const { deviceId, query, params } = await fixedDevice(customerId);
  const { deviceUserId } = params;
  assert.equal(
    (await h.update(writeReq(superAdmin, 1, { query, params, body: { password: DEVICE_PASSWORD, reason: 'initial' } })))
      .status,
    200,
  );
  const state = async () => {
    const res = await h.detail(req(superAdmin, { query, params }));
    assert.equal(res.status, 200);
    assertOpenApiResponse('getDeviceUser', res.status, res.body);
    return ((res.body as DataBody).data.syncStates as Record<string, unknown>[])[0]!;
  };
  await prisma.deviceUserSyncReceipt.create({
    data: {
      id: 'cp09-z-old',
      deviceId,
      deviceUserId,
      entityVersion: 2,
      servedAt: NOW,
      acknowledgedAt: NOW,
      deviceReportedLastSyncAt: NOW,
    },
  });
  assert.equal((await state()).snapshotStatus, 'ACKNOWLEDGED');
  const result = await h.update(
    writeReq(superAdmin, 2, { params, query, body: { password: 'cp09-new-credential', reason: '轮换' } }),
  );
  assert.equal(result.status, 200);
  const pending = await state();
  assert.equal(pending.entityVersion, 3);
  assert.equal(pending.snapshotStatus, 'NOT_SERVED');
  assert.isNull(pending.deliveredEntityVersion);
  assert.isNull(pending.snapshotServedAt);
  assert.isNull(pending.deviceReportedLastSyncAt);
  assert.equal(pending.deviceApplyStatus, 'NOT_REPORTED');
  await prisma.deviceUserSyncReceipt.create({
    data: { id: 'cp09-a-new', deviceId, deviceUserId, entityVersion: 3, servedAt: NOW },
  });
  const events = await prisma.outboxEvent.findMany({ where: { aggregateId: deviceUserId } });
  for (const event of events) {
    const version = (event.payload as { entityVersion: number }).entityVersion;
    await prisma.outboxEvent.update({
      where: { id: event.id },
      data: { id: version === 2 ? 'cp09-z-event' : 'cp09-a-event', createdAt: NOW },
    });
  }
  const served = await state();
  assert.equal(served.entityVersion, 3);
  assert.equal(served.deliveredEntityVersion, 3);
  assert.equal(served.snapshotStatus, 'SERVED');
  assert.equal(served.deviceApplyStatus, 'NOT_REPORTED');
});

test('CP-09 误将新密码或验证材料填进原因时审计遮蔽，正常原因保留', async () => {
  const h = handlers();
  const customerId = await plantCustomer();
  const { params, query } = await fixedDevice(customerId);
  for (const [index, reason] of ['误填 cp09-private-audit-1', '误填 ' + DEVICE_USER_PHC, '定期轮换'].entries()) {
    const version = index + 1;
    const result = await h.update(
      writeReq(superAdmin, version, { query, params, body: { password: 'cp09-private-audit-' + version, reason } }),
    );
    assert.equal(result.status, 200);
  }
  const rows = await prisma.auditLog.findMany({ where: { customerId, objectType: 'deviceUser' } });
  assert.lengthOf(rows, 3);
  assert.equal(rows.filter((r) => r.reason === '[REDACTED]').length, 2);
  assert.equal(rows.filter((r) => r.reason === '定期轮换').length, 1);
});

test('CP-08 首次分配和同客换站保留两份凭据，真实转客后重新设置，隔离旧回执', async () => {
  const deviceId = await plantDevice(null, { lifecycle: 'Onboarded' });
  await prisma.device.update({ where: { id: deviceId }, data: { deviceUserState: 'NOT_READY' } });
  const accounts = () =>
    prisma.deviceUser.findMany({ where: { fixedDeviceId: deviceId }, orderBy: { username: 'asc' } });
  const pair = await accounts();
  const h = handlers(),
    query = { scopeDeviceId: deviceId };
  const list = async () => ((await h.list(req(superAdmin, { query }))).body as ListBody).data;
  const initialCustomer = await plantCustomer();
  const assign = async (customerId: string, siteName: string, seconds: number) => {
    const site = await prisma.site.create({ data: { customerId, name: siteName } });
    const input = { deviceId, customerId, siteId: site.id };
    const at = () => new Date(NOW.getTime() + seconds * 1000);
    await assignDevice(prisma, superAdmin, input, at);
    await assignDevice(prisma, superAdmin, input, at);
  };
  await assign(initialCustomer, 'first', -3);
  assert.sameMembers(
    (await list()).map((u) => u.deviceUserId),
    pair.map((u) => u.id),
  );
  const set = async (id: string, version: number) => {
    const result = await h.update(
      writeReq(superAdmin, version, {
        query,
        params: { deviceUserId: id },
        body: { password: DEVICE_PASSWORD + version, reason: 'setup' },
      }),
    );
    assert.equal(result.status, 200);
  };
  for (const user of pair) await set(user.id, 1);
  const previous = await accounts();
  await assign(initialCustomer, 'second', -2);
  assert.deepEqual(await accounts(), previous);
  await prisma.deviceUserSyncReceipt.create({
    data: { deviceId, deviceUserId: pair[0]!.id, entityVersion: 2, servedAt: NOW },
  });
  const currentCustomer = await plantCustomer();
  await assign(currentCustomer, 'third', -1);
  const current = await accounts();
  assert.lengthOf(current, 2);
  assert.isTrue(current.every((u) => u.customerId === currentCustomer && u.version === 3 && !u.passwordHash));
  assert.isTrue((await list()).every((u) => !u.passwordConfigured));
  const detail = await h.detail(req(superAdmin, { query, params: { deviceUserId: pair[0]!.id } }));
  assertOpenApiResponse('getDeviceUser', 200, detail.body);
  const state = ((detail.body as DataBody).data.syncStates as Record<string, unknown>[])[0]!;
  assert.equal(state.notificationStatus, 'NOT_REQUESTED');
  assert.equal(state.snapshotStatus, 'NOT_SERVED');
  await set(current[0]!.id, 3);
  assert.lengthOf(await listDeviceUsersForSync({ client: prisma }, currentCustomer, deviceId), 0);
  await set(current[1]!.id, 3);
  const delivered = await listDeviceUsersForSync({ client: prisma }, currentCustomer, deviceId);
  assert.lengthOf(delivered, 2);
  assert.isFalse(delivered.some((u) => previous.some((p) => p.passwordHash === u.passwordHash)));
});

test('CP-08 损坏的设备验证值或缺失分配不会触发单账户交付', async () => {
  const customerId = await plantCustomer();
  const { deviceId, users } = await fixedDevice(customerId);
  const read = () => listDeviceUsersForSync({ client: prisma }, customerId, deviceId);
  await prisma.deviceUser.updateMany({ where: { fixedDeviceId: deviceId }, data: { passwordHash: DEVICE_USER_PHC } });
  await prisma.device.update({ where: { id: deviceId }, data: { deviceUserState: 'READY' } });
  assert.lengthOf(await read(), 2);
  await prisma.deviceUser.update({
    where: { id: users[1]!.id },
    data: { passwordHash: '$argon2id$v=19$m=32768,t=3,p=1$AA$AA' },
  });
  assert.deepEqual(await read(), []);
  await prisma.deviceUser.update({ where: { id: users[1]!.id }, data: { passwordHash: DEVICE_USER_PHC } });
  await prisma.deviceUserAssignment.updateMany({
    where: { deviceId, deviceUserId: users[1]!.id },
    data: { status: 'REVOKED', revokedAt: NOW },
  });
  assert.deepEqual(await read(), []);
});

test('CP-08 预建账户不能单独删除，临时设备可在同一事务完整清理', async () => {
  const deviceId = await plantDevice(null, { lifecycle: 'Onboarded' });
  await prisma.device.update({ where: { id: deviceId }, data: { deviceUserState: 'NOT_READY' } });
  const where = { fixedDeviceId: deviceId };
  const plan = await previewDeviceUserCutover(prisma, [deviceId]);
  assert.isTrue(plan[0]!.unassigned);
  await rejects(prisma.deviceUser.deleteMany({ where }));
  assert.equal(await prisma.deviceUser.count({ where }), 2);
  await prisma.$transaction(async (tx) => {
    await tx.deviceUser.deleteMany({ where });
    await tx.device.delete({ where: { id: deviceId } });
  });
  assert.equal(await prisma.deviceUser.count({ where }), 0);
});
