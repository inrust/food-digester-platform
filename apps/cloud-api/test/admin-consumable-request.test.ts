/**
 * BE-CNS-02 耗材更换申请工作流 API 验收（PGlite 真实 PostgreSQL）。
 *
 * 验收基准覆盖：
 * - “未处理→正在处理→完成处理”完整链路可复验（PENDING→PROCESSING→COMPLETED）；
 * - 跳级、重复处理（409）、跨 Customer（404 租户隔离）和未授权角色（403）失败；
 * - 同设备同耗材开放申请重复创建幂等返回现有记录；
 * - 状态迁移 If-Match；完成后保留完整历史（申请时间/来源/处理人/备注/完成时间 + 审计）。
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConsumableOutbox } from '../../../scripts/device-simulator/consumable-requests.js';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, test } from 'vitest';
import { assert, expect } from 'vitest';
import type { PrismaClient } from '@fdp/database';
import { certificateFingerprintFromPem } from '@fdp/auth';
import type { ActorContext } from '@fdp/auth';
import { ADMIN_CONSUMABLE_ERROR_HTTP_STATUS, createAdminConsumableRequestHandlers } from '../src/index.js';
import type { AdminHttpRequest } from '../src/index.js';
import { createTestDb } from './helpers.js';
import { assertOpenApiResponse } from './openapi-response.js';
import { contractHandler, deviceContract } from '../../../contracts/testing/device-contract.js';
import { createDeviceApiLambdaHandler } from '../src/runtime/device-lambda.js';
import { deviceConsumableRoutes } from '../src/device/consumable-request-handler.js';
import { parseConsumableRequestTime } from '../src/consumable/request-policy.js';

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
  return createAdminConsumableRequestHandlers({ client: prisma, now });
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
type ErrorBody = { error: { code: string; message: string; requestId: string } };

let seq = 0;
async function plantDevice(options: { withCustomer?: boolean; lifecycle?: string } = {}) {
  seq += 1;
  let customerId: string | undefined;
  if (options.withCustomer !== false) {
    const customer = await prisma.customer.create({ data: { name: `Customer REQ ${seq}` } });
    customerId = customer.id;
  }
  const deviceId = `dev-req-${seq}`;
  await prisma.device.create({
    data: {
      id: deviceId,
      serialNumber: `SN-REQ-${seq}`,
      model: 'BNX-100',
      hardwareVersion: 'HW1.0',
      manufacturer: 'Hiddenjoy',
      manufactureDate: new Date('2026-01-01T00:00:00Z'),
      lifecycleStatus: options.lifecycle ?? 'Active',
      ...(customerId ? { customerId } : {}),
    },
  });
  return { deviceId, customerId };
}

async function createReq(h: ReturnType<typeof handlers>, deviceId: string, consumableType = 'CARBON_FILTER') {
  const res = await h.create(req(superAdmin, { body: { deviceId, consumableType, note: '余量不足' } }));
  return res;
}

async function auditCount(requestId: string, action: string) {
  return prisma.auditLog.count({ where: { objectId: requestId, action, result: 'SUCCESS' } });
}

describe('完整链路：未处理→正在处理→完成处理', () => {
  test('创建→处理→完成；每步状态/处理人/备注/完成时间/审计', async () => {
    const h = handlers();
    const { deviceId, customerId } = await plantDevice();

    // 创建（PENDING，source=ADMIN，requestedBy/requestedAt）
    const created = await createReq(h, deviceId);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assertOpenApiResponse('createConsumableRequest', 201, created.body);
    const c = (created.body as DataBody).data;
    assert.equal(c.status, 'PENDING');
    assert.equal(c.source, 'ADMIN');
    assert.equal(c.requestedBy, 'admin-1');
    assert.equal(c.customerId, customerId);
    assert.equal(c.replayed, false);
    assert.equal(c.version, 1);
    const application = { note: '余量不足', source: 'RECORDED' };
    const handling = { note: '已派单', source: 'RECORDED' };
    const completion = { note: '已更换碳滤网', source: 'RECORDED' };
    assert.deepEqual(c.stageNotes, { request: application });
    const requestId = c.requestId as string;

    // 列表/详情可见
    const detail = await h.detail(req(auditor, { params: { requestId } }));
    assert.equal(detail.status, 200);
    assert.equal((detail.body as DataBody).data.status, 'PENDING');

    // 处理 PENDING→PROCESSING（processedBy 记录）
    const processing = await h.process(writeReq(operator, 1, { params: { requestId }, body: { note: '已派单' } }));
    assert.equal(processing.status, 200, JSON.stringify(processing.body));
    assert.equal((processing.body as DataBody).data.status, 'PROCESSING');
    assert.equal((processing.body as DataBody).data.processedBy, 'op-1');
    assert.equal((processing.body as DataBody).data.version, 2);
    assert.deepEqual((processing.body as DataBody).data.stageNotes, { request: application, processing: handling });

    // 完成 PROCESSING→COMPLETED（completedAt + processNote）
    const completed = await h.complete(
      writeReq(superAdmin, 2, { params: { requestId }, body: { note: '已更换碳滤网' } }),
    );
    assert.equal(completed.status, 200);
    const done = (completed.body as DataBody).data;
    assert.equal(done.status, 'COMPLETED');
    assert.equal(done.processNote, '已更换碳滤网');
    assert.deepEqual(done.stageNotes, { request: application, processing: handling, completion });
    assertOpenApiResponse('completeConsumableRequest', 200, completed.body);
    assert.equal(done.completedAt, NOW.toISOString());
    assert.equal(done.version, 3);

    // 审计：create/process/complete 各恰好一次（完成后保留完整历史）
    assert.equal(
      await prisma.auditLog.count({
        where: { objectId: deviceId, action: 'consumable.request.create', result: 'SUCCESS' },
      }),
      1,
    );
    assert.equal(await auditCount(requestId, 'consumable.request.process'), 1);
    assert.equal(await auditCount(requestId, 'consumable.request.complete'), 1);
    // 终态行保留（可再查询）
    const kept = await h.detail(req(auditor, { params: { requestId } }));
    assert.equal((kept.body as DataBody).data.status, 'COMPLETED');
    assert.deepEqual((kept.body as DataBody).data.stageNotes, done.stageNotes);
    const list = await h.list(req(auditor, { query: { deviceId } }));
    assert.deepEqual((list.body as ListBody).data[0]?.stageNotes, done.stageNotes);
    assertOpenApiResponse('listConsumableRequests', 200, list.body);
  });

  test('跳级/重复处理/终态迁移 409；缺 If-Match 400；If-Match 漂移 409 VERSION_CONFLICT；缺强制备注 400', async () => {
    const h = handlers();
    const { deviceId } = await plantDevice();
    const created = await createReq(h, deviceId);
    const requestId = (created.body as DataBody).data.requestId as string;

    // 跳级 PENDING→COMPLETED → 409
    const skip = await h.complete(writeReq(superAdmin, 1, { params: { requestId }, body: { note: '跳级' } }));
    assert.equal(skip.status, 409);
    assert.equal((skip.body as ErrorBody).error.code, 'CONFLICT');
    // 缺 If-Match → 400
    assert.equal((await h.process(req(operator, { params: { requestId }, body: {} }))).status, 400);
    // 完成缺备注 → 400
    assert.equal((await h.complete(writeReq(superAdmin, 1, { params: { requestId }, body: {} }))).status, 400);
    // 正常推进到 PROCESSING
    await h.process(writeReq(operator, 1, { params: { requestId }, body: {} }));
    // If-Match 漂移（version 1 已消费）→ 409 VERSION_CONFLICT（状态校验合法但版本漂移）
    const stale = await h.cancel(writeReq(superAdmin, 1, { params: { requestId }, body: { note: 'x' } }));
    assert.equal(stale.status, 409);
    assert.equal((stale.body as ErrorBody).error.code, 'VERSION_CONFLICT');
    // 完成
    await h.complete(writeReq(operator, 2, { params: { requestId }, body: { note: 'done' } }));
    // 重复处理（COMPLETED→PROCESSING）→ 409
    assert.equal((await h.process(writeReq(operator, 3, { params: { requestId }, body: {} }))).status, 409);
    // 重复完成 → 409
    assert.equal((await h.complete(writeReq(operator, 3, { params: { requestId }, body: { note: 'x' } }))).status, 409);
    // 写被拒后无审计污染
    assert.equal(await auditCount(requestId, 'consumable.request.process'), 1);
  });

  test('取消路径：PENDING→CANCELLED 强制原因；CANCELLED 终态不可再迁移', async () => {
    const h = handlers();
    const { deviceId } = await plantDevice();
    const created = await createReq(h, deviceId);
    const requestId = (created.body as DataBody).data.requestId as string;
    // 取消缺原因 → 400
    assert.equal((await h.cancel(writeReq(superAdmin, 1, { params: { requestId }, body: {} }))).status, 400);
    const cancelled = await h.cancel(writeReq(superAdmin, 1, { params: { requestId }, body: { note: '误报' } }));
    assert.equal(cancelled.status, 200);
    assert.equal((cancelled.body as DataBody).data.status, 'CANCELLED');
    assert.deepEqual((cancelled.body as DataBody).data.stageNotes, {
      request: { note: '余量不足', source: 'RECORDED' },
      cancellation: { note: '误报', source: 'RECORDED' },
    });
    assert.equal(
      (await h.process(writeReq(superAdmin, 2, { params: { requestId }, body: {} }))).status,
      409,
      '终态不可迁移',
    );
    assert.equal(await auditCount(requestId, 'consumable.request.cancel'), 1);
  });
});

describe('幂等与冲突', () => {
  test('同设备同耗材开放申请重复创建幂等返回现有记录；终态后可再申请；不同耗材互不影响', async () => {
    const h = handlers();
    const { deviceId } = await plantDevice();
    const first = await createReq(h, deviceId, 'CARBON_FILTER');
    const firstId = (first.body as DataBody).data.requestId as string;

    // 重复申请 → 200 replayed=true 返回现有记录，无新行/审计
    const dup = await h.create(
      req(superAdmin, { body: { deviceId, consumableType: 'CARBON_FILTER', note: '重复申请' } }),
    );
    assert.equal(dup.status, 200);
    const d = (dup.body as DataBody).data;
    assert.equal(d.requestId, firstId);
    assert.equal(d.replayed, true);
    assert.deepEqual(d.stageNotes, { request: { note: '余量不足', source: 'RECORDED' } });
    assert.equal(await prisma.consumableRequest.count({ where: { deviceId, consumableType: 'CARBON_FILTER' } }), 1);
    assert.equal(
      await prisma.auditLog.count({
        where: { objectId: deviceId, action: 'consumable.request.create', result: 'SUCCESS' },
      }),
      1,
    );

    // PROCESSING 仍属开放状态 → 幂等
    await h.process(writeReq(operator, 1, { params: { requestId: firstId }, body: {} }));
    const dup2 = await createReq(h, deviceId, 'CARBON_FILTER');
    assert.equal((dup2.body as DataBody).data.replayed, true);

    // 不同耗材互不影响
    const other = await createReq(h, deviceId, 'BIO_ADDITIVE');
    assert.equal(other.status, 201);
    assert.equal((other.body as DataBody).data.replayed, false);

    // 完成后可再申请（开放索引释放）
    await h.complete(writeReq(superAdmin, 2, { params: { requestId: firstId }, body: { note: 'done' } }));
    const again = await createReq(h, deviceId, 'CARBON_FILTER');
    assert.equal(again.status, 201);
    assert.equal((again.body as DataBody).data.replayed, false);
    assert.notEqual((again.body as DataBody).data.requestId, firstId);
  });

  test('非法类型 400；设备不存在 404；未分配 Customer/Retired 409', async () => {
    const h = handlers();
    const { deviceId } = await plantDevice();
    for (const consumableType of [
      'CATALYST',
      '活性碳包',
      '特制活性菌',
      'Activated Carbon Bag',
      'Special Active Bacteria',
    ]) {
      assert.equal((await h.create(req(superAdmin, { body: { deviceId, consumableType } }))).status, 400);
    }
    assert.equal(
      (await h.create(req(superAdmin, { body: { deviceId: 'dev-missing', consumableType: 'CARBON_FILTER' } }))).status,
      404,
    );
    const unassigned = await plantDevice({ withCustomer: false });
    assert.equal(
      (await h.create(req(superAdmin, { body: { deviceId: unassigned.deviceId, consumableType: 'CARBON_FILTER' } })))
        .status,
      409,
    );
    const retired = await plantDevice({ lifecycle: 'Retired' });
    assert.equal(
      (await h.create(req(superAdmin, { body: { deviceId: retired.deviceId, consumableType: 'CARBON_FILTER' } })))
        .status,
      409,
    );
  });
});

describe('权限与租户隔离', () => {
  test('未授权角色创建/处理 403；跨 Customer 详情 404；Customer 列表租户隔离；未认证 401', async () => {
    const h = handlers();
    const { deviceId, customerId } = await plantDevice();
    const created = await createReq(h, deviceId);
    const requestId = (created.body as DataBody).data.requestId as string;
    const customerAdmin: ActorContext = {
      ...superAdmin,
      actorId: 'ca-1',
      actorType: 'customer',
      roles: ['CustomerAdmin'],
      customerId: customerId as string,
    };
    const otherCustomerAdmin: ActorContext = { ...customerAdmin, actorId: 'ca-2', customerId: 'cust-other' };

    // CustomerAdmin 无 device:write → 创建/处理 403
    assert.equal(
      (await h.create(req(customerAdmin, { body: { deviceId, consumableType: 'BIO_ADDITIVE' } }))).status,
      403,
    );
    assert.equal((await h.process(writeReq(customerAdmin, 1, { params: { requestId }, body: {} }))).status, 403);
    assert.equal((await h.complete(writeReq(auditor, 1, { params: { requestId }, body: { note: 'x' } }))).status, 403);
    // CustomerAdmin 读本 Customer 放行；跨 Customer 详情 404
    assert.equal((await h.detail(req(customerAdmin, { params: { requestId } }))).status, 200);
    assert.equal((await h.detail(req(otherCustomerAdmin, { params: { requestId } }))).status, 404);
    const list = await h.list(req(otherCustomerAdmin, {}));
    assert.equal((list.body as ListBody).data.length, 0, '租户隔离：他 Customer 不可见');
    const { serialNumber } = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
    const ownHardware = await h.list(req(customerAdmin, { query: { serialNumber: serialNumber.toLowerCase() } }));
    assert.deepEqual(
      (ownHardware.body as ListBody).data.map((row) => row.requestId),
      [requestId],
    );
    for (const [actor, search] of [
      [customerAdmin, deviceId],
      [otherCustomerAdmin, serialNumber],
    ] as const) {
      const response = await h.list(req(actor, { query: { serialNumber: search } }));
      assert.deepEqual((response.body as ListBody).data, []);
    }
    // Auditor 跨 Customer 只读
    assert.equal((await h.detail(req(auditor, { params: { requestId } }))).status, 200);
    // 未认证 401；不存在 404
    assert.equal((await h.list(req(undefined, {}))).status, 401);
    assert.equal((await h.detail(req(auditor, { params: { requestId: 'req-missing' } }))).status, 404);
    // 非法状态筛选 400
    assert.equal((await h.list(req(auditor, { query: { status: 'BOGUS' } }))).status, 400);
  });
});

describe('契约一致性', () => {
  const REST_DIR = new URL('../../../contracts/rest/', import.meta.url);
  const loadJson = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(name, REST_DIR)), 'utf8'));

  test('错误码与 CT-05 目录一致；DTO 与 OpenAPI 契约一致', async () => {
    const catalog = new Map<string, number>(
      (loadJson('error-codes.json').errorCodes as { code: string; httpStatus: number }[]).map((e) => [
        e.code,
        e.httpStatus,
      ]),
    );
    for (const [code, status] of Object.entries(ADMIN_CONSUMABLE_ERROR_HTTP_STATUS)) {
      assert.equal(catalog.get(code), status, `${code} 与 CT-05 目录不一致`);
    }
    const api = loadJson('admin-consumable-request-api.json');
    const { deviceId } = await plantDevice();
    const created = await createReq(handlers(), deviceId);
    const data = (created.body as DataBody).data;
    assert.deepEqual(
      Object.keys(data).sort(),
      Object.keys(api.components.schemas.ConsumableRequest.properties)
        .filter((key) => key !== 'serialNumber')
        .sort(),
    );
    assert.include(data, { siteId: null, siteName: null, region: null, subregion: null });
  });

  test('consumable 模块无任何 AWS 依赖', () => {
    const dir = fileURLToPath(new URL('../src/consumable/', import.meta.url));
    for (const file of readdirSync(dir)) {
      const source = readFileSync(`${dir}/${file}`, 'utf8');
      assert.ok(!/@fdp\/aws-clients|@aws-sdk|aws-sdk/.test(source), `${file} 引用了 AWS 客户端`);
    }
  });
});

test('R20 旧字段原样读回并在新版更新前留存；并发完成和取消只有胜方写入备注', async () => {
  const h = handlers();
  const { deviceId, customerId } = await plantDevice();
  const old = await prisma.consumableRequest.create({
    data: {
      customerId: customerId!,
      deviceId,
      consumableType: 'CARBON_FILTER',
      requestedBy: 'old',
      processNote: '旧来源未确认',
    },
  });
  const params = { requestId: old.id };
  const legacy = await h.detail(req(auditor, { params }));
  assert.deepEqual((legacy.body as DataBody).data.stageNotes, { legacy: ['旧来源未确认'] });
  const processing = await h.process(writeReq(operator, 1, { params, body: { note: '现场处理中' } }));
  assert.equal(processing.status, 200);
  const outcomes = await Promise.all([
    h.complete(writeReq(operator, 2, { params, body: { note: '更换结束' } })),
    h.cancel(writeReq(superAdmin, 2, { params, body: { note: '更换已取消' } })),
  ]);
  assert.deepEqual(outcomes.map((response) => response.status).sort(), [200, 409]);
  const stored = await prisma.consumableRequest.findUniqueOrThrow({ where: { id: old.id } });
  const winner = stored.status === 'COMPLETED' ? 'completion' : 'cancellation';
  const winnerNote = winner === 'completion' ? '更换结束' : '更换已取消';
  assert.equal(stored.version, 3);
  assert.deepEqual(stored.stageNotes, {
    legacy: ['旧来源未确认'],
    processing: { note: '现场处理中', source: 'RECORDED' },
    [winner]: { note: winnerNote, source: 'RECORDED' },
  });
  assert.equal(stored.processNote, winnerNote);
  assert.equal(
    (await auditCount(old.id, 'consumable.request.complete')) + (await auditCount(old.id, 'consumable.request.cancel')),
    1,
  );
});

const T12_CLIENT = 't12-controlled-uplink.1';
const DAY = 86_400_000;

async function plantReportingDevice() {
  const { deviceId, customerId } = await plantDevice();
  const site = await prisma.site.create({
    data: { customerId: customerId!, name: 'T12 受控站点', region: '华东', subregion: '上海' },
  });
  await prisma.device.update({ where: { id: deviceId }, data: { siteId: site.id } });
  const assignment = await prisma.deviceAssignment.create({
    data: {
      deviceId,
      customerId: customerId!,
      siteId: site.id,
      assignedBy: 't12-fixture',
      assignedAt: new Date(NOW.getTime() - 2 * DAY),
    },
  });
  const pem =
    '-----BEGIN CERTIFICATE-----\n' + Buffer.from(deviceId).toString('base64') + '\n-----END CERTIFICATE-----';
  await prisma.deviceCertificate.create({
    data: {
      deviceId,
      id: `t12-${deviceId}`,
      fingerprint: certificateFingerprintFromPem(pem),
      status: 'ACTIVE',
      certificatePem: pem,
      packageCiphertext: Buffer.from('fixture'),
      notBefore: new Date(NOW.getTime() - 10 * DAY),
      notAfter: new Date(NOW.getTime() + 10 * DAY),
    },
  });
  return { deviceId, customerId: customerId!, siteId: site.id, assignmentId: assignment.id, pem };
}

type ReportingDevice = Awaited<ReturnType<typeof plantReportingDevice>>;

const closedRoutes = () => {
  const unused = async () => ({ status: 404, body: {} });
  return {
    certificateStatus: unused,
    certificateRotate: unused,
    sync: unused,
    deactivate: unused,
    otaDownload: unused,
    mediaUpload: unused,
  };
};

function deviceIntake(...devices: readonly ReportingDevice[]) {
  return deviceIntakeForTargets(JSON.stringify(devices.map(({ deviceId }) => deviceId)));
}

function deviceIntakeForTargets(targets: string) {
  const router = createDeviceApiLambdaHandler({
    ...closedRoutes(),
    ...deviceConsumableRoutes({ client: prisma, now }, targets),
  });
  const operationId = 'submitDeviceConsumableRequest';
  const invoke = contractHandler(
    operationId,
    async ({
      body,
      device,
      forged,
    }: {
      body: unknown;
      device: ReportingDevice | undefined;
      forged: ReportingDevice | undefined;
    }) => {
      const result = await router({
        httpMethod: 'POST',
        path: deviceContract.get(operationId).path,
        body: JSON.stringify(body),
        ...(forged ? { identity: { clientCertPem: forged.pem } } : {}),
        requestContext: {
          requestId: 't12-device-intake',
          ...(device ? { identity: { clientCert: { clientCertPem: device.pem } } } : {}),
        },
      });
      return { status: result.statusCode, body: JSON.parse(result.body) as DataBody & ErrorBody };
    },
  );
  return (body: unknown, device?: ReportingDevice, forged?: ReportingDevice) => invoke({ body, device, forged });
}

function deviceRequest(requestKey: string) {
  return {
    schemaVersion: 1,
    clientVersion: T12_CLIENT,
    requestKey,
    consumableType: 'CARBON_FILTER',
    occurredAt: new Date(NOW.getTime() - DAY).toISOString(),
    note: '设备检测到滤网需要更换',
  };
}

test('CP-02 only the certified device ID controls admission, including with a legacy build map', async () => {
  const a = await plantReportingDevice();
  const b = await plantReportingDevice();
  const original = { ...deviceRequest('upgrade-retry'), clientVersion: '5.0.67' };
  const upgraded = { ...original, clientVersion: '5.0.68' };
  const submit = deviceIntakeForTargets(JSON.stringify({ [a.deviceId]: original.clientVersion }));
  const first = await submit(original, a);
  assert.equal(first.status, 201);
  const retry = await submit(upgraded, a);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body.data, { ...first.body.data, outcome: 'REPLAYED' });
  assert.equal((await submit({ ...upgraded, consumableType: 'BIO_ADDITIVE' }, a)).status, 409);
  assert.equal((await submit(original, b, a)).status, 403);
  assert.equal((await submit(upgraded, b)).status, 403);
  assert.equal(await prisma.consumableRequest.count({ where: { deviceId: a.deviceId } }), 1);
  assert.equal(await prisma.consumableRequest.count({ where: { deviceId: b.deviceId } }), 0);
});

test('E/T12 R20 device TLS intake validates published schemas and reads work back through the admin workflow', async () => {
  const a = await plantReportingDevice();
  const b = await plantReportingDevice();
  const submit = deviceIntake(a, b);
  const initial = deviceRequest('offline-same-key');
  for (const config of [
    undefined,
    '{{resolve:ssm:/fdp/test/cp02/device-ids:1}}',
    '/fdp/test/cp02/device-ids',
    JSON.stringify(JSON.stringify([a.deviceId])),
    '{',
    'null',
    '{}',
    '[]',
    '["*"]',
    JSON.stringify([a.deviceId, '*']),
    JSON.stringify([a.deviceId, 1]),
    JSON.stringify({ [a.deviceId]: T12_CLIENT, '*': T12_CLIENT }),
    JSON.stringify({ [a.deviceId]: '' }),
  ])
    assert.deepEqual(deviceConsumableRoutes({ client: prisma, now }, config), {});

  assert.equal((await deviceIntake()(initial, a)).status, 404);
  assert.equal((await submit(initial, undefined, a)).status, 401);
  assert.equal((await deviceIntake(b)(initial, a)).status, 403);
  for (const clientVersion of [undefined, null, 123, '', ' ', ' leading', 'trailing ', 'x'.repeat(101)]) {
    const invalidVersion = await submit({ ...initial, clientVersion }, a);
    assert.equal(invalidVersion.status, 400);
    assert.equal(invalidVersion.body.error.code, 'VALIDATION_FAILED');
  }
  for (const invalid of [
    { consumableType: 'CARBON_FILTER' },
    { ...initial, requestKey: '' },
    { ...initial, occurredAt: undefined },
    { ...initial, schemaVersion: 2 },
    { ...initial, siteId: a.siteId },
    { ...initial, region: '其他区域' },
    { ...initial, deviceId: b.deviceId },
    { ...initial, customerId: b.customerId },
    { ...initial, consumableType: 'TYPE_NOT_IN_DEC_008' },
    { ...initial, consumableType: '活性碳包' },
    { ...initial, consumableType: 'Special Active Bacteria' },
    { ...initial, occurredAt: '2026-08-32T12:00:00Z' },
    { ...initial, occurredAt: '2026-08-31T12:00:00Z' },
  ])
    assert.equal((await submit(invalid, a)).status, 400);
  assert.equal(await prisma.consumableDeviceSubmission.count({ where: { deviceId: a.deviceId } }), 0);

  const concurrent = await Promise.all([submit(initial, a), submit(initial, a)]);
  assert.deepEqual(concurrent.map(({ status }) => status).sort(), [200, 201]);
  const first = concurrent.find(({ status }) => status === 201)!;
  const id = first.body.data.requestId as string;
  assert.deepEqual(first.body.data, { requestKey: initial.requestKey, requestId: id, outcome: 'CREATED' });
  const replay = concurrent.find(({ status }) => status === 200)!;
  assert.deepEqual(replay.body.data, { requestKey: initial.requestKey, requestId: id, outcome: 'REPLAYED' });
  const reused = await submit({ ...initial, note: '不同载荷' }, a);
  assert.equal(reused.status, 409);
  assert.equal(reused.body.error.code, 'IDEMPOTENCY_CONFLICT');
  const other = await submit(initial, b);
  assert.equal(other.status, 201);
  assert.notEqual(other.body.data.requestId, id);
  assert.isFalse(Object.hasOwn(first.body.data, 'customerId'));

  const admin = handlers();
  const params = { requestId: id };
  const owner: ActorContext = {
    ...superAdmin,
    actorType: 'customer',
    roles: ['CustomerViewer'],
    customerId: a.customerId,
  };
  const outsider = { ...owner, customerId: b.customerId };
  const detail = await admin.detail(req(owner, { params }));
  assertOpenApiResponse('getConsumableRequest', detail.status, detail.body);
  const pending = (detail.body as DataBody).data;
  assert.include(pending, { source: 'DEVICE', requestedBy: a.deviceId, customerId: a.customerId, status: 'PENDING' });
  assert.equal((await admin.detail(req(outsider, { params }))).status, 404);
  assert.equal((await admin.process(writeReq(auditor, 1, { params, body: { note: '越权' } }))).status, 403);
  assert.equal((await admin.process(writeReq(operator, 1, { params, body: { note: '处理人已接单' } }))).status, 200);
  const completed = await admin.complete(writeReq(operator, 2, { params, body: { note: '现场已更换' } }));
  assertOpenApiResponse('completeConsumableRequest', completed.status, completed.body);
  assert.deepEqual((completed.body as DataBody).data.stageNotes, {
    request: { note: initial.note, source: 'RECORDED' },
    processing: { note: '处理人已接单', source: 'RECORDED' },
    completion: { note: '现场已更换', source: 'RECORDED' },
  });
  const terminalReplay = await submit(initial, a);
  assert.deepEqual(terminalReplay.body.data, { requestKey: initial.requestKey, requestId: id, outcome: 'REPLAYED' });
  assert.equal(await prisma.consumableRequest.count({ where: { deviceId: a.deviceId } }), 1);
  const receipt = await prisma.consumableDeviceSubmission.findFirstOrThrow({ where: { deviceId: a.deviceId } });
  assert.equal(receipt.assignmentId, a.assignmentId);
  assert.equal(receipt.occurredAt.toISOString(), initial.occurredAt);
  const audit = await prisma.auditLog.findMany({
    where: { objectId: a.deviceId, action: 'consumable.request.create', result: 'SUCCESS' },
  });
  assert.lengthOf(audit, 1);
  assert.include(audit[0], { actorId: a.deviceId, actorRole: 'DEVICE', requestId: 't12-device-intake' });
});

test('E/T12 R20 intake rolls back on partial failure and old scope cannot be credited after reassignment', async () => {
  const a = await plantReportingDevice();
  const b = await plantReportingDevice();
  const submit = deviceIntake(a, b);
  const body = deviceRequest('partial-failure');
  await prisma.$executeRawUnsafe(`CREATE FUNCTION t12_fail_submission() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'controlled submission write failure'; END $$`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER t12_fail_submission BEFORE INSERT ON consumable_device_submissions
    FOR EACH ROW EXECUTE FUNCTION t12_fail_submission()`);
  try {
    assert.equal((await submit(body, a)).status, 500);
    assert.equal(await prisma.consumableRequest.count({ where: { deviceId: a.deviceId } }), 0);
    assert.equal(await prisma.consumableDeviceSubmission.count({ where: { deviceId: a.deviceId } }), 0);
    assert.equal(await auditCount(a.deviceId, 'consumable.request.create'), 0);
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER t12_fail_submission ON consumable_device_submissions');
    await prisma.$executeRawUnsafe('DROP FUNCTION t12_fail_submission()');
  }
  const success = await submit(body, a);
  assert.equal(success.status, 201);
  await prisma.device.update({ where: { id: a.deviceId }, data: { lifecycleStatus: 'Suspended' } });
  assert.equal((await submit(deviceRequest('suspended'), a)).status, 403);
  await prisma.device.update({
    where: { id: a.deviceId },
    data: { lifecycleStatus: 'Active', customerId: b.customerId, siteId: b.siteId },
  });
  const noAssignment = await submit(deviceRequest('no-current-assignment'), a);
  assert.equal(noAssignment.status, 409);
  const reassignedAt = new Date(NOW.getTime() - 1_000);
  await prisma.deviceAssignment.update({
    where: { id: a.assignmentId },
    data: { status: 'ENDED', endedAt: reassignedAt },
  });
  await prisma.deviceAssignment.create({
    data: {
      deviceId: a.deviceId,
      customerId: b.customerId,
      siteId: b.siteId,
      assignedBy: 'fixture',
      assignedAt: reassignedAt,
    },
  });
  for (const entry of [body, deviceRequest('first-late-submit')]) {
    const old = await submit(entry, a);
    assert.equal(old.status, 409);
    assert.notProperty(old.body, 'data');
  }
  const previousOpen = await submit({ ...deviceRequest('new-tenant-current-time'), occurredAt: NOW.toISOString() }, a);
  assert.equal(previousOpen.status, 409);
  assert.notProperty(previousOpen.body, 'data');
  const history = await handlers().detail(
    req(operator, { params: { requestId: success.body.data.requestId as string } }),
  );
  assert.include((history.body as DataBody).data, { customerId: a.customerId, siteId: a.siteId, region: '华东' });
  const withDifferentType = await submit(
    {
      ...deviceRequest('current-tenant-different-type'),
      occurredAt: NOW.toISOString(),
      consumableType: 'BIO_ADDITIVE',
    },
    a,
  );
  assert.equal(withDifferentType.status, 201);
  assert.equal(
    (
      await prisma.consumableRequest.findUniqueOrThrow({
        where: { id: withDifferentType.body.data.requestId as string },
      })
    ).customerId,
    b.customerId,
  );
});

test('E/T12 R20 matching an open legacy request and closing the compatibility window preserve existing operations', async () => {
  const device = await plantReportingDevice();
  const submit = deviceIntake(device);
  const cutoff = parseConsumableRequestTime(new Date(NOW.getTime() + 500).toISOString());
  assert.isNull(parseConsumableRequestTime('2026-02-30T00:00:00Z'));
  const compatibility = createAdminConsumableRequestHandlers({ client: prisma, now, legacyCreateUntil: cutoff });
  const legacy = await createReq(compatibility, device.deviceId);
  assert.equal(legacy.status, 201);
  const adminId = (legacy.body as DataBody).data.requestId as string;
  const deviceBody = deviceRequest('coalesced-on-admin');
  const linked = await submit(deviceBody, device);
  assert.deepEqual(linked.body.data, { requestKey: deviceBody.requestKey, requestId: adminId, outcome: 'LINKED_OPEN' });
  const before = await compatibility.list(req(operator, { query: { deviceId: device.deviceId } }));
  assertOpenApiResponse('listConsumableRequests', before.status, before.body);
  assert.equal((before.body as ListBody).meta.legacyCreationOffered, false);
  const after = createAdminConsumableRequestHandlers({
    client: prisma,
    now: () => new Date(cutoff!),
    legacyCreateUntil: cutoff,
  });
  const blocked = await createReq(after, device.deviceId, 'BIO_ADDITIVE');
  assert.equal(blocked.status, 403);
  const current = await submit(
    { ...deviceBody, requestKey: 'device-own-application', consumableType: 'BIO_ADDITIVE' },
    device,
  );
  assert.equal(current.status, 201);
  const view = await after.list(req(operator, { query: { deviceId: device.deviceId } }));
  assert.deepEqual((view.body as ListBody).data.map(({ source }) => source).sort(), ['ADMIN', 'DEVICE']);
  const params = { requestId: adminId };
  assert.equal((await after.detail(req(operator, { params }))).status, 200);
  assert.equal((await after.process(writeReq(operator, 1, { params, body: { note: '处理旧工单' } }))).status, 200);
  assert.equal((await after.cancel(writeReq(operator, 2, { params, body: { note: '确认重复' } }))).status, 200);
  assert.deepEqual((await submit(deviceBody, device)).body.data, {
    requestKey: deviceBody.requestKey,
    requestId: adminId,
    outcome: 'REPLAYED',
  });
  const rolledBack = await createReq(handlers(), device.deviceId);
  assert.equal(rolledBack.status, 201);
  const legacyList = await handlers().list(req(operator));
  assert.notProperty((legacyList.body as ListBody).meta, 'legacyCreationOffered');
});

test('E/T12 R20 concurrent legacy and device intake create one open request', async () => {
  const device = await plantReportingDevice();
  const submit = deviceIntake(device);
  const [legacy, candidate] = await Promise.all([
    createReq(handlers(), device.deviceId),
    submit(deviceRequest('parallel-sources'), device),
  ]);
  assert.deepEqual([legacy.status, candidate.status].sort(), [200, 201]);
  assert.equal((legacy.body as DataBody).data.requestId, candidate.body.data.requestId);
  assert.equal(await prisma.consumableRequest.count({ where: { deviceId: device.deviceId } }), 1);
  assert.equal(await prisma.consumableDeviceSubmission.count({ where: { deviceId: device.deviceId } }), 1);
});

test('CP-02 offline queue survives APP upgrade, lost response, retries and completion', async ({ onTestFinished }) => {
  const device = await plantReportingDevice();
  const submit = deviceIntake(device);
  const root = mkdtempSync(join(tmpdir(), 'cp02-outbox-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const occurredAt = new Date(NOW.getTime() - DAY);
  let loseReply = true;
  const transport: Parameters<typeof openConsumableOutbox>[1] = {
    deviceId: device.deviceId,
    clientVersion: T12_CLIENT,
    now: () => occurredAt,
    async post(path, body) {
      assert.equal(path, deviceContract.get('submitDeviceConsumableRequest').path);
      assert.deepEqual(Object.keys(body).sort(), [
        'clientVersion',
        'consumableType',
        'occurredAt',
        'requestKey',
        'schemaVersion',
      ]);
      const response = await submit(body, device);
      if (loseReply) {
        assert.equal(response.status, 201);
        loseReply = false;
        throw new Error('lost response');
      }
      return response;
    },
  };
  const offline = openConsumableOutbox(root, transport);
  const carbon = offline.enqueue('CARBON_FILTER');
  const bio = offline.enqueue('BIO_ADDITIVE');
  assert.deepEqual(openConsumableOutbox(root, { ...transport, deviceId: 'other' }).pending(), []);
  assert.equal(await prisma.consumableRequest.count({ where: { deviceId: device.deviceId } }), 0);
  const otherOnly = deviceIntake(await plantReportingDevice());
  const denied = openConsumableOutbox(root, { ...transport, post: (_, body) => otherOnly(body, device) });
  assert.equal((await denied.deliver(bio)).status, 403);
  assert.sameMembers(denied.pending(), [carbon, bio]);
  await expect(offline.deliver(carbon)).rejects.toThrow(/lost response/);
  const client = openConsumableOutbox(root, {
    ...transport,
    clientVersion: 'upgraded.build',
    now,
    post(path, body) {
      assert.equal(body.clientVersion, 'upgraded.build');
      return transport.post(path, body);
    },
  });
  assert.sameMembers(client.pending(), [carbon, bio]);
  const replay = await client.deliver(carbon);
  assert.equal(replay.status, 200);
  assert.equal((replay.body as DataBody).data.outcome, 'REPLAYED');
  const id = (replay.body as DataBody).data.requestId as string;
  const second = await client.deliver(bio);
  assert.equal(second.status, 201);
  assert.notEqual((second.body as DataBody).data.requestId, id);
  assert.deepEqual(client.pending(), []);
  const admin = handlers();
  const list = await admin.list(req(operator, { query: { deviceId: device.deviceId } }));
  assertOpenApiResponse('listConsumableRequests', list.status, list.body);
  const rows = (list.body as ListBody).data;
  assert.sameMembers(
    rows.map((row) => row.consumableType),
    ['CARBON_FILTER', 'BIO_ADDITIVE'],
  );
  for (const row of rows) {
    assert.include(row, {
      source: 'DEVICE',
      status: 'PENDING',
      requestedAt: occurredAt.toISOString(),
      deviceId: device.deviceId,
      requestedBy: device.deviceId,
      customerId: device.customerId,
      siteId: device.siteId,
      siteName: 'T12 受控站点',
      region: '华东',
      subregion: '上海',
    });
  }
  const params = { requestId: id };
  for (const status of ['PENDING', 'PROCESSING']) {
    const detail = await admin.detail(req(operator, { params }));
    assert.equal((detail.body as DataBody).data.status, status);
    const key = client.enqueue('CARBON_FILTER');
    const linked = await client.deliver(key);
    assert.deepEqual((linked.body as DataBody).data, { requestId: id, requestKey: key, outcome: 'LINKED_OPEN' });
    if (status === 'PENDING') {
      const process = await admin.process(writeReq(operator, 1, { params, body: { note: '确认受理' } }));
      assertOpenApiResponse('processConsumableRequest', process.status, process.body);
      assert.equal(process.status, 200);
    }
  }
  await prisma.site.update({
    where: { id: device.siteId },
    data: { name: '新站名', region: '华南', subregion: '广州' },
  });
  const completed = await admin.complete(writeReq(operator, 2, { params, body: { note: '更换完成' } }));
  assert.equal(completed.status, 200);
  const history = await admin.detail(req(operator, { params }));
  assertOpenApiResponse('getConsumableRequest', history.status, history.body);
  assert.include((history.body as DataBody).data, {
    status: 'COMPLETED',
    siteName: 'T12 受控站点',
    region: '华东',
    subregion: '上海',
  });
  const next = await client.deliver(client.enqueue('CARBON_FILTER'));
  assert.equal(next.status, 201);
  const nextId = (next.body as DataBody).data.requestId as string;
  assert.notEqual(nextId, id);
  const current = await admin.detail(req(operator, { params: { requestId: nextId } }));
  assert.include((current.body as DataBody).data, { region: '华南', subregion: '广州', siteName: '新站名' });
  assert.equal(await prisma.consumableRequest.count({ where: { deviceId: device.deviceId } }), 3);
  assert.equal(await prisma.consumableDeviceSubmission.count({ where: { deviceId: device.deviceId } }), 5);
});

test('CP-02 rejects inactive and mismatched owners; rejected or malformed receipts do not erase the original event', async ({
  onTestFinished,
}) => {
  const a = await plantReportingDevice();
  const b = await plantReportingDevice();
  const submit = deviceIntake(a);
  const root = mkdtempSync(join(tmpdir(), 'cp02-reject-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const transport: Parameters<typeof openConsumableOutbox>[1] = {
    deviceId: a.deviceId,
    clientVersion: T12_CLIENT,
    now,
    post: (_, body) => submit(body, a),
  };
  const client = openConsumableOutbox(root, transport);
  const key = client.enqueue('BIO_ADDITIVE');
  const bad = openConsumableOutbox(root, {
    ...transport,
    post: async () => ({
      status: 201,
      body: { data: { requestKey: 'other', requestId: 'other', outcome: 'CREATED' } },
    }),
  });
  await expect(bad.deliver(key)).rejects.toThrow(/Invalid consumable request receipt/);
  await prisma.site.update({ where: { id: a.siteId }, data: { status: 'SUSPENDED' } });
  assert.equal((await client.deliver(key)).status, 409);
  await prisma.site.update({ where: { id: a.siteId }, data: { status: 'ACTIVE' } });
  await prisma.customer.update({ where: { id: a.customerId }, data: { status: 'SUSPENDED' } });
  assert.equal((await client.deliver(key)).status, 409);
  await prisma.customer.update({ where: { id: a.customerId }, data: { status: 'ACTIVE' } });
  await expect(prisma.device.update({ where: { id: a.deviceId }, data: { siteId: b.siteId } })).rejects.toThrow(
    /site\/customer mismatch/,
  );
  const otherSite = await prisma.site.create({ data: { customerId: a.customerId, name: '同客未分配站点' } });
  await prisma.device.update({ where: { id: a.deviceId }, data: { siteId: otherSite.id } });
  assert.equal((await client.deliver(key)).status, 409);
  await prisma.device.update({ where: { id: a.deviceId }, data: { siteId: null, customerId: null } });
  assert.equal((await client.deliver(key)).status, 409);
  assert.deepEqual(client.pending(), [key]);
  assert.equal(await prisma.consumableRequest.count({ where: { deviceId: a.deviceId } }), 0);
  assert.equal(await prisma.consumableDeviceSubmission.count({ where: { deviceId: a.deviceId } }), 0);
});

test('CP-03 open counts span pages, scoped filters use the original location and terminal requests remain in history', async () => {
  const a = await plantReportingDevice();
  const b = await plantReportingDevice();
  const c = await plantReportingDevice();
  const h = handlers();
  const owner: ActorContext = {
    ...superAdmin,
    actorType: 'customer',
    roles: ['CustomerViewer'],
    customerId: a.customerId,
  };
  const read = async (query: Record<string, string> = {}, actor = owner) => {
    const response = await h.list(req(actor, { query: { status: 'OPEN', limit: '1', ...query } }));
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assertOpenApiResponse('listConsumableRequests', 200, response.body);
    return response.body as ListBody;
  };
  const serial = (await prisma.device.findUniqueOrThrow({ where: { id: a.deviceId } })).serialNumber;
  const same = { customerId: a.customerId, requestedBy: 'platform', requestedAt: NOW };
  const east = {
    ...same,
    deviceId: a.deviceId,
    region: 'East',
    subregion: 'Shanghai',
    siteId: a.siteId,
    siteName: 'Original',
  };
  const oldSite = await prisma.site.create({ data: { customerId: a.customerId, name: 'West site' } });
  await prisma.device.update({ where: { id: b.deviceId }, data: { customerId: a.customerId, siteId: oldSite.id } });
  const west = {
    ...same,
    deviceId: b.deviceId,
    region: 'West',
    subregion: 'Chengdu',
    siteId: oldSite.id,
    siteName: 'West site',
  };
  // Simulate a transfer with open tickets: B is now a different customer's device.
  await prisma.consumableRequest.createMany({
    data: [
      { ...east, consumableType: 'CARBON_FILTER', id: 'cp03-3', status: 'PENDING' },
      { ...east, consumableType: 'BIO_ADDITIVE', id: 'cp03-2', status: 'PROCESSING' },
      { ...west, consumableType: 'BIO_ADDITIVE', id: 'cp03-1', status: 'PENDING' },
      {
        ...west,
        customerId: c.customerId,
        deviceId: c.deviceId,
        consumableType: 'CARBON_FILTER',
        id: 'cp03-hidden',
        status: 'PENDING',
      },
      ...Array.from({ length: 202 }, (_, i) => ({
        ...same,
        deviceId: a.deviceId,
        consumableType: 'CARBON_FILTER',
        status: 'CANCELLED',
        id: 'history-' + i,
      })),
    ],
  });
  await prisma.device.update({ where: { id: b.deviceId }, data: { customerId: b.customerId, siteId: b.siteId } });
  const first = await read({ customerId: c.customerId });
  const second = await read({ cursor: String(first.meta.nextCursor) });
  const third = await read({ cursor: String(second.meta.nextCursor) });
  for (const page of [first, second, third])
    assert.deepEqual(page.meta.openCounts, { CARBON_FILTER: 1, BIO_ADDITIVE: 2 });
  assert.deepEqual(
    [first, second, third].flatMap((p) => p.data.map((row) => row.requestId)),
    ['cp03-3', 'cp03-2', 'cp03-1'],
  );
  assert.isNull(third.meta.nextCursor);
  assert.include(first.data[0], { serialNumber: serial, siteName: 'Original', region: 'East', subregion: 'Shanghai' });
  const filtered = await read({
    serialNumber: serial.toLowerCase(),
    region: 'East',
    subregion: 'Shanghai',
    siteId: a.siteId,
    consumableType: 'BIO_ADDITIVE',
  });
  assert.deepEqual(
    filtered.data.map((row) => row.requestId),
    ['cp03-2'],
  );
  assert.deepEqual(filtered.meta.openCounts, { CARBON_FILTER: 0, BIO_ADDITIVE: 1 });
  assert.isEmpty((await read({ serialNumber: serial, region: 'West' })).data);
  assert.isEmpty((await read({ deviceId: b.deviceId }, { ...owner, customerId: b.customerId })).data);
  for (const query of [{ cursor: 'bad' }, { limit: '101' }, { limit: '0' }]) {
    assert.equal((await h.list(req(owner, { query }))).status, 400);
  }
  assert.equal(
    (await h.list(req({ ...owner, customerId: c.customerId }, { query: { cursor: String(first.meta.nextCursor) } })))
      .status,
    400,
  );
  assert.equal(
    (await h.complete(writeReq(operator, 1, { params: { requestId: 'cp03-2' }, body: { note: 'done' } }))).status,
    200,
  );
  assert.equal(
    (await h.cancel(writeReq(operator, 1, { params: { requestId: 'cp03-3' }, body: { note: 'cancel' } }))).status,
    200,
  );
  const remaining = await read({ cursor: String(first.meta.nextCursor) });
  assert.deepEqual(
    remaining.data.map((row) => row.requestId),
    ['cp03-1'],
  );
  assert.deepEqual(remaining.meta.openCounts, { CARBON_FILTER: 0, BIO_ADDITIVE: 1 });
  assert.isEmpty((await read({ region: 'East' })).data);
  assert.equal((await read({ status: 'COMPLETED' })).data[0].processNote, 'done');
  const history1 = await read({ status: 'CANCELLED', limit: '100' });
  const history2 = await read({ status: 'CANCELLED', limit: '100', cursor: String(history1.meta.nextCursor) });
  const history3 = await read({ status: 'CANCELLED', limit: '100', cursor: String(history2.meta.nextCursor) });
  const history = [...history1.data, ...history2.data, ...history3.data];
  assert.equal(history.length, 203);
  assert.equal(new Set(history.map((row) => row.requestId)).size, 203);
  assert.equal(history.find((row) => row.requestId === 'cp03-3')?.processNote, 'cancel');
  assert.deepEqual(history3.meta.openCounts, { CARBON_FILTER: 0, BIO_ADDITIVE: 0 });
});
