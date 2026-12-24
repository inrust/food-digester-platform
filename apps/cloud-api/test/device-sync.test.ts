/**
 * BE-SYNC-01 Unified Device Sync API 验收（PGlite 真实 PostgreSQL + 全部 migration）。
 *
 * 验收基准覆盖：
 * - 完整事实快照：Assignment（名称/Region/授权窗口）、Alias、License/Entitlements/签名、
 *   Device Users（DEC-004 验证材料四字段）、Configuration、Operational Status 六域齐备；
 * - 不同生命周期快照正确：Active（300s）/Suspended（900s，可同步）/Maintenance（DEC-001 注入）；
 * - 未分配/未许可状态：assignment/license/configuration 为 null、deviceUsers 为空；
 * - Customer 数据不串线：仅本 Customer 且 ACTIVE 分配到本设备的用户下发；停用用户不下发；
 * - 未来生效配置不下发；etag 稳定域内容寻址（重复一致、alias 变更后变化）；
 * - 认证：DEC-014 窗口内待确认 Retired 仅 Sync 放行，窗口关闭 → 403；未登记/缺身份 → 401。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, test } from 'vitest';
import { assert } from 'vitest';
import type { PrismaClient } from '@fdp/database';
import { certificateFingerprintFromPem } from '@fdp/auth';
import { createRedactingLogger } from '@fdp/observability';
import { contractHandler, createAjv } from '../../../contracts/testing/device-contract.js';
import { createNotificationPublisher } from '../../ingestion-worker/src/outbox/notification-publisher.js';
import { createAdminDeviceAssignmentHandlers } from '../src/admin/device-assignment/handler.js';
import { assignDevice } from '../src/admin/device-assignment/service.js';
import { createAdminSettingsHandlers } from '../src/admin/settings/handler.js';
import type { DeviceSyncSnapshot } from '../src/device/sync.js';
import type { DeviceUserDetailView } from '../src/admin/device-user/service.js';
import {
  createAdminDeviceUserHandlers,
  verifyDeviceUserPassword,
  DEVICE_SYNC_ERROR_HTTP_STATUS,
  createDeviceSyncHandler,
} from '../src/index.js';
import type { DeviceSyncHandlerDeps } from '../src/index.js';
import { deviceLoginFixture } from './device-login-fixture.js';
import { createTestDb } from './helpers.js';
import { createAdminConfigurationHandlers } from '../src/admin/configuration/handler.js';
import type { DeviceConfigurationEditorView } from '../src/admin/configuration/service.js';
import { parseVerifiedDeviceClientTargets } from '../src/device/verified-client-targets.js';
import type { ConfigurationDeliveryView } from '../src/device/configuration-delivery.js';
import { assertOpenApiResponse } from './openapi-response.js';

const NOW = new Date('2026-08-30T08:00:00Z');
const now = () => NOW;
const DAY_MS = 86_400_000;
const DEVICE_USER_PHC =
  '$argon2id$v=19$m=32768,t=3,p=1$AAECAwQFBgcICQoLDA0ODw$u+TOcl2LGub4w/cLIdrGdoG/cbU//EuAXDXm+qRHfqs';
/** DEC-001 冻结值（组合根经 getMaintenanceSyncIntervalSeconds() 注入，测试直接给值）。 */
const MAINTENANCE_SYNC_SECONDS = 900;

let pg: Awaited<ReturnType<typeof createTestDb>>['pg'];
let prisma: InstanceType<typeof PrismaClient>;

beforeAll(async () => {
  ({ pg, prisma } = await createTestDb());
}, 60_000);

afterAll(async () => {
  await prisma.$disconnect();
  await pg.close();
});

function handler(): ReturnType<typeof createDeviceSyncHandler> {
  const deps: DeviceSyncHandlerDeps = {
    client: prisma,
    now,
    maintenanceSyncIntervalSeconds: MAINTENANCE_SYNC_SECONDS,
  };
  return checkedCreateDeviceSyncHandler(deps);
}

function fixturePem(seed: string): string {
  const body = Buffer.from(`sync-cert-${seed}`, 'utf8').toString('base64');
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----`;
}

let seq = 0;

interface PlantedDevice {
  deviceId: string;
  pem: string;
  customerId: string | null;
  siteId: string | null;
}

interface PlantOptions {
  readonly lifecycleStatus?: string;
  readonly operationalStatus?: string | null;
  readonly alias?: string | null;
  readonly withAssignment?: boolean;
  readonly customerName?: string;
  readonly customerId?: string;
  readonly model?: string;
  readonly lastHeartbeatAt?: Date | null;
}

async function plantDevice(options: PlantOptions = {}): Promise<PlantedDevice> {
  seq += 1;
  const n = seq;
  const lifecycleStatus = options.lifecycleStatus ?? 'Active';
  const withAssignment = options.withAssignment ?? true;

  let customerId: string | null = null;
  let siteId: string | null = null;
  if (withAssignment) {
    const customer = options.customerId
      ? { id: options.customerId }
      : await prisma.customer.create({ data: { name: options.customerName ?? `Customer SYNC ${n}` } });
    const site = await prisma.site.create({
      data: { customerId: customer.id, name: `Site SYNC ${n}`, region: 'CN-East', subregion: 'Shanghai' },
    });
    customerId = customer.id;
    siteId = site.id;
  }

  const deviceId = `dev-sync-${n}`;
  await prisma.device.create({
    data: {
      id: deviceId,
      serialNumber: `SN-SYNC-${n}`,
      model: options.model ?? 'BNX-100',
      hardwareVersion: 'HW1.0',
      manufacturer: 'Hiddenjoy',
      manufactureDate: new Date('2026-01-01T00:00:00Z'),
      lifecycleStatus,
      alias: options.alias === undefined ? `发酵罐-${n}` : options.alias,
      customerId,
      siteId,
      firmwareVersion: 'FW-2.1.0',
    },
  });

  if (withAssignment && customerId && siteId) {
    await prisma.deviceAssignment.create({
      data: {
        deviceId,
        customerId,
        siteId,
        status: 'ACTIVE',
        assignedBy: 'admin-1',
        assignedAt: new Date(NOW.getTime() - 10 * DAY_MS),
      },
    });
  }

  const pem = fixturePem(`${n}`);
  await prisma.deviceCertificate.create({
    data: {
      id: `cert-sync-${n}`,
      deviceId,
      fingerprint: certificateFingerprintFromPem(pem),
      status: 'ACTIVE',
      certificatePem: pem,
      packageCiphertext: Buffer.from('sync-secret-package'),
      notBefore: new Date(NOW.getTime() - 30 * DAY_MS),
      notAfter: new Date(NOW.getTime() + 200 * DAY_MS),
    },
  });

  if (options.operationalStatus !== undefined || options.lastHeartbeatAt !== undefined) {
    await prisma.deviceLatestState.create({
      data: {
        deviceId,
        customerId,
        operationalStatus: options.operationalStatus ?? null,
        lastHeartbeatAt:
          options.lastHeartbeatAt === undefined ? new Date(NOW.getTime() - 60_000) : options.lastHeartbeatAt,
      },
    });
  }

  return { deviceId, pem, customerId, siteId };
}

async function plantLicense(deviceId: string, customerId: string, status: string): Promise<string> {
  const license = await prisma.license.create({
    data: {
      deviceId,
      customerId,
      status,
      validFrom: new Date(NOW.getTime() - 5 * DAY_MS),
      validTo: new Date(NOW.getTime() + 60 * DAY_MS),
      signature: `sig-${deviceId}`,
      createdBy: 'admin-1',
      entitlements: {
        create: [
          { code: 'REMOTE_CONTROL', enabled: true },
          { code: 'OTA_UPDATE', enabled: true },
          { code: 'ESG_REPORTING', enabled: false },
        ],
      },
    },
  });
  return license.id;
}

async function plantDeviceUser(
  customerId: string,
  username: string,
  opts: { status?: string; assignTo?: string } = {},
): Promise<string> {
  const user = await prisma.deviceUser.create({
    data: {
      customerId,
      username,
      displayName: username,
      passwordHash: DEVICE_USER_PHC,
      status: opts.status ?? 'ACTIVE',
    },
  });
  if (opts.assignTo) {
    await prisma.deviceUserAssignment.create({
      data: {
        deviceUserId: user.id,
        deviceId: opts.assignTo,
        customerId,
        status: 'ACTIVE',
        assignedAt: new Date(NOW.getTime() - DAY_MS),
      },
    });
  }
  return user.id;
}

const VALID_PAYLOAD = {
  heartbeatInterval: 60,
  telemetryInterval: 30,
  cameraRefreshInterval: 1,
  temperatureThreshold: 80,
};

async function plantConfiguration(target: { deviceId?: string; model?: string }, effectiveAt: Date): Promise<string> {
  const config = await prisma.deviceConfiguration.create({
    data: {
      name: `CFG-${target.deviceId ?? target.model}`,
      targetDeviceId: target.deviceId ?? null,
      targetModel: target.model ?? null,
      createdBy: 'admin-1',
    },
  });
  await prisma.configurationVersion.create({
    data: {
      configurationId: config.id,
      version: 1,
      payload: VALID_PAYLOAD,
      status: 'PUBLISHED',
      effectiveAt,
    },
  });
  return config.id;
}

type ErrorBody = { error: { code: string; message: string; requestId: string } };

const dataOf = (res: { body: unknown }) => res.body as Record<string, any>;
const syncReceiptStore = () =>
  (
    prisma as unknown as {
      deviceUserSyncReceipt: {
        findUnique(args: Record<string, unknown>): Promise<{
          servedAt: Date;
          acknowledgedAt: Date | null;
          deviceReportedLastSyncAt: Date | null;
        } | null>;
      };
    }
  ).deviceUserSyncReceipt;

describe('POST /api/v1/device/sync（完整事实快照）', () => {
  test.each([
    ['ACTIVE', 'Active', 300],
    ['MAINTENANCE', 'Maintenance', 900],
    ['SUSPENDED', 'Suspended', 300],
    ['RETIRED', 'Retired', 300],
  ] as const)('历史 MQTT %s 归一为 REST %s，ETag 与规范值一致', async (legacy, canonical, interval) => {
    const ctx = await plantDevice({ lifecycleStatus: 'Onboarded', operationalStatus: legacy });
    const first = await handler()({ identity: { clientCertPem: ctx.pem }, requestId: 'legacy-status' });
    assert.equal(first.status, 200);
    assert.equal(dataOf(first).operationalStatus.operationalStatus, canonical);
    assert.equal(dataOf(first).operationalStatus.syncIntervalSeconds, interval);
    await prisma.deviceLatestState.update({
      where: { deviceId: ctx.deviceId },
      data: { operationalStatus: canonical },
    });
    const second = await handler()({ identity: { clientCertPem: ctx.pem }, requestId: 'canonical-status' });
    assert.equal(dataOf(first).etag, dataOf(second).etag);
  });

  test('未知最新态不能泄漏进 REST 枚举；无可用生命周期回退时为 null', async () => {
    const ctx = await plantDevice({ lifecycleStatus: 'Onboarded', operationalStatus: 'UNRECOGNIZED' });
    const res = await handler()({ identity: { clientCertPem: ctx.pem }, requestId: 'unknown-status' });
    assert.equal(res.status, 200);
    assert.isNull(dataOf(res).operationalStatus.operationalStatus);
  });

  test('六域齐备：Assignment/Alias/License+签名/Device Users+验证材料/Configuration/Operational Status', async () => {
    const { deviceId, pem, customerId, siteId } = await plantDevice({
      lifecycleStatus: 'Active',
      operationalStatus: 'Active',
      lastHeartbeatAt: new Date(NOW.getTime() - 60_000),
      customerName: 'Customer FULL',
    });
    const licenseId = await plantLicense(deviceId, customerId as string, 'Active');
    const userId = await plantDeviceUser(customerId as string, 'operator-full', { assignTo: deviceId });
    const configId = await plantConfiguration({ deviceId }, new Date(NOW.getTime() - DAY_MS));

    const res = await handler()({
      identity: { clientCertPem: pem },
      body: { lastSyncTime: '2026-08-30T07:00:00Z' },
      requestId: 'req-s1',
    });
    assert.equal(res.status, 200);
    const data = dataOf(res);

    assert.equal(data.deviceId, deviceId);
    assert.equal(data.snapshotAt, NOW.toISOString());
    assert.equal(data.lastSyncTime, '2026-08-30T07:00:00.000Z');
    assert.equal(typeof data.etag, 'string');

    // Assignment：名称 + Region + 授权窗口
    assert.equal(data.assignment.customerId, customerId);
    assert.equal(data.assignment.customerName, 'Customer FULL');
    assert.equal(data.assignment.siteId, siteId);
    assert.equal(data.assignment.siteName, `Site SYNC ${seq}`);
    assert.equal(data.assignment.region, 'CN-East');
    assert.equal(data.assignment.subregion, 'Shanghai');
    assert.equal(data.assignment.endedAt, null);

    // Device Metadata：别名
    assert.equal(data.device.alias, `发酵罐-${seq}`);
    assert.equal(data.device.serialNumber, `SN-SYNC-${seq}`);
    assert.equal(data.device.model, 'BNX-100');
    assert.equal(data.device.firmwareVersion, 'FW-2.1.0');

    // License：状态/有效期/Entitlements（仅 enabled）/签名/版本
    assert.equal(data.license.licenseId, licenseId);
    assert.equal(data.license.status, 'ACTIVE');
    assert.match(data.license.validFrom, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(data.license.validTo, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(data.license.signature, `sig-${deviceId}`);
    assert.equal(data.license.effective, true);
    assert.deepEqual([...data.license.entitlements].sort(), ['OTA', 'REMOTE_CONTROL']);

    // Device Users：DEC-004@1.0.0 PHC（Sync 唯一下发通道）
    assert.equal(data.deviceUsers.length, 1);
    const u = data.deviceUsers[0];
    assert.equal(u.userId, userId);
    assert.equal(u.username, 'operator-full');
    assert.equal(u.displayName, 'operator-full');
    assert.equal(u.passwordHash, DEVICE_USER_PHC);
    assert.equal(u.status, 'ACTIVE');

    const offered = await syncReceiptStore().findUnique({
      where: { deviceId_deviceUserId_entityVersion: { deviceId, deviceUserId: userId, entityVersion: 1 } },
    });
    assert.equal(offered?.servedAt.toISOString(), NOW.toISOString());
    assert.equal(offered?.acknowledgedAt, null);

    const acknowledged = await handler()({
      identity: { clientCertPem: pem },
      body: { lastSyncTime: NOW.toISOString() },
      requestId: 'req-s1-ack',
    });
    assert.equal(acknowledged.status, 200);
    const confirmed = await syncReceiptStore().findUnique({
      where: { deviceId_deviceUserId_entityVersion: { deviceId, deviceUserId: userId, entityVersion: 1 } },
    });
    assert.equal(confirmed?.acknowledgedAt?.toISOString(), NOW.toISOString());
    assert.equal(confirmed?.deviceReportedLastSyncAt?.toISOString(), NOW.toISOString());

    // Configuration：设备定向已生效版本
    assert.equal(data.configuration.heartbeatInterval, 60);
    assert.equal(data.configuration.telemetryInterval, 30);
    assert.ok(configId);

    // Operational Status：Active + ONLINE + 300s
    assert.equal(data.operationalStatus.lifecycleStatus, 'Active');
    assert.equal(data.operationalStatus.operationalStatus, 'Active');
    assert.equal(data.operationalStatus.connectivity, 'ONLINE');
    assert.equal(data.operationalStatus.syncIntervalSeconds, 300);
  });

  test('未分配/未许可设备：assignment/license/configuration 为 null、deviceUsers 为空（型号配置仍可下发）', async () => {
    const unassigned = await plantDevice({ lifecycleStatus: 'Onboarded', withAssignment: false });
    const res = await handler()({ identity: { clientCertPem: unassigned.pem }, requestId: 'req-s2' });
    assert.equal(res.status, 200);
    const data = dataOf(res);
    assert.equal(data.assignment, null);
    assert.equal(data.license, null);
    assert.deepEqual(data.deviceUsers, []);
    assert.equal(data.configuration, null);
    assert.equal(data.operationalStatus.lifecycleStatus, 'Onboarded');
    assert.equal(data.operationalStatus.connectivity, 'OFFLINE');
    assert.equal(data.operationalStatus.syncIntervalSeconds, 300);

    // 型号定向配置对未分配设备仍下发
    const modelCfg = await plantDevice({ lifecycleStatus: 'Onboarded', withAssignment: false });
    await plantConfiguration({ model: 'BNX-100' }, new Date(NOW.getTime() - DAY_MS));
    const res2 = await handler()({ identity: { clientCertPem: modelCfg.pem }, requestId: 'req-s3' });
    assert.equal(res2.status, 200);
    assert.ok(dataOf(res2).configuration, '型号定向配置应下发');
  });

  test('Suspended 设备可同步且节奏 900s；Maintenance 节奏经 DEC-001 注入', async () => {
    const suspended = await plantDevice({
      lifecycleStatus: 'Suspended',
      operationalStatus: 'Suspended',
      customerName: 'Customer SUSP',
    });
    const res = await handler()({ identity: { clientCertPem: suspended.pem }, requestId: 'req-s4' });
    assert.equal(res.status, 200);
    assert.equal(dataOf(res).operationalStatus.syncIntervalSeconds, 900);

    const maintenance = await plantDevice({
      lifecycleStatus: 'Active',
      operationalStatus: 'Maintenance',
      customerName: 'Customer MAINT',
    });
    const res2 = await handler()({ identity: { clientCertPem: maintenance.pem }, requestId: 'req-s5' });
    assert.equal(res2.status, 200);
    const op = dataOf(res2).operationalStatus;
    assert.equal(op.operationalStatus, 'Maintenance');
    assert.equal(op.syncIntervalSeconds, MAINTENANCE_SYNC_SECONDS, 'Maintenance 节奏由 DEC-001 注入');
  });

  test('Customer 数据不串线；停用用户与未分配本设备的用户不下发', async () => {
    const a = await plantDevice({ customerName: 'Customer A' });
    const b = await plantDevice({ customerName: 'Customer B' });
    await plantDeviceUser(a.customerId as string, 'op-a-assigned', { assignTo: a.deviceId });
    await plantDeviceUser(a.customerId as string, 'op-a-not-assigned');
    await plantDeviceUser(a.customerId as string, 'op-a-disabled', { status: 'DISABLED', assignTo: a.deviceId });
    await plantDeviceUser(b.customerId as string, 'op-b', { assignTo: b.deviceId });

    const res = await handler()({ identity: { clientCertPem: a.pem }, requestId: 'req-s6' });
    assert.equal(res.status, 200);
    const users = dataOf(res).deviceUsers;
    assert.equal(users.length, 1, '仅本 Customer + ACTIVE + 分配到本设备');
    assert.equal(users[0].username, 'op-a-assigned');

    const resB = await handler()({ identity: { clientCertPem: b.pem }, requestId: 'req-s7' });
    assert.equal(dataOf(resB).deviceUsers.length, 1);
    assert.equal(dataOf(resB).deviceUsers[0].username, 'op-b');
    assert.notEqual(dataOf(resB).assignment.customerName, dataOf(res).assignment.customerName);
  });

  test('未来生效配置不下发；过期 License 标记 effective=false 但仍可见最新状态', async () => {
    const d = await plantDevice({ customerName: 'Customer FUT', model: 'BNX-FUT' });
    await plantConfiguration({ deviceId: d.deviceId }, new Date(NOW.getTime() + DAY_MS));
    await plantLicense(d.deviceId, d.customerId as string, 'Expired');

    const res = await handler()({ identity: { clientCertPem: d.pem }, requestId: 'req-s8' });
    assert.equal(res.status, 200);
    const data = dataOf(res);
    assert.equal(data.configuration, null, '未来生效版本不下发');
    assert.equal(data.license.status, 'EXPIRED');
    assert.equal(data.license.effective, false);
  });

  test('etag 稳定域内容寻址：重复一致；alias 变更后变化；心跳变化不影响 etag', async () => {
    const d = await plantDevice({
      customerName: 'Customer ETAG',
      operationalStatus: 'Active',
      lastHeartbeatAt: new Date(NOW.getTime() - 60_000),
    });
    const first = dataOf(await handler()({ identity: { clientCertPem: d.pem }, requestId: 'req-s9' }));
    const second = dataOf(await handler()({ identity: { clientCertPem: d.pem }, requestId: 'req-s10' }));
    assert.equal(second.etag, first.etag, '重复同步 etag 一致');

    // volatile 域（心跳）变化不影响 etag
    await prisma.deviceLatestState.update({
      where: { deviceId: d.deviceId },
      data: { lastHeartbeatAt: new Date(NOW.getTime() - 5_000) },
    });
    const heartbeatChanged = dataOf(await handler()({ identity: { clientCertPem: d.pem }, requestId: 'req-s11' }));
    assert.equal(heartbeatChanged.etag, first.etag, '心跳为 volatile 域');

    // 稳定域（alias）变化 → etag 变化
    await prisma.device.update({ where: { id: d.deviceId }, data: { alias: '新别名' } });
    const aliasChanged = dataOf(await handler()({ identity: { clientCertPem: d.pem }, requestId: 'req-s12' }));
    assert.notEqual(aliasChanged.etag, first.etag);
  });
});

describe('证书 REST 验证提交', () => {
  test('仅成功快照的提交回调记录验证时间；错误响应不提供回调', async () => {
    const d = await plantDevice({ withAssignment: false });
    const where = { fingerprint: certificateFingerprintFromPem(d.pem) };
    const result = await handler()({ identity: { clientCertPem: d.pem }, requestId: 'rest-proof' });
    assert.equal(result.status, 200);
    assert.isNull((await prisma.deviceCertificate.findUnique({ where }))?.restVerifiedAt);
    await result.onCommitted?.();
    await result.onCommitted?.();
    const row = await prisma.deviceCertificate.findUnique({ where });
    assert.equal(row?.restVerifiedAt?.toISOString(), NOW.toISOString());
    assert.isNull(row?.mqttVerifiedAt);
    const bad = await handler()({
      identity: { clientCertPem: d.pem },
      body: { unknown: true },
      requestId: 'bad-proof',
    });
    assert.equal(bad.status, 400);
    assert.isUndefined(bad.onCommitted);
  });
});

describe('认证与请求校验', () => {
  test('DEC-014：Retired 待确认在 72h 内可 Sync，到达边界即 → 403', async () => {
    const retired = await plantDevice({ lifecycleStatus: 'Retired', customerName: 'Customer RET' });
    await prisma.deviceRetirement.create({
      data: {
        deviceId: retired.deviceId,
        reason: 'retire',
        initiatedBy: 'admin',
        initiatedAt: new Date(NOW.getTime() - 71 * 60 * 60 * 1000),
      },
    });
    const allowed = await handler()({
      identity: { clientCertPem: retired.pem },
      requestId: 'req-s13a',
      body: { serviceHotlineVersion: 1, customerTypeVersion: 1 },
    });
    assert.equal(allowed.status, 200);
    assert.isNull(dataOf(allowed).serviceHotline);
    assert.isNull(dataOf(allowed).customerType);
    assert.equal(dataOf(allowed).operationalStatus.lifecycleStatus, 'Retired');

    await prisma.deviceRetirement.update({
      where: { deviceId: retired.deviceId },
      data: { initiatedAt: new Date(NOW.getTime() - 72 * 60 * 60 * 1000) },
    });
    const resRetired = await handler()({ identity: { clientCertPem: retired.pem }, requestId: 'req-s13b' });
    assert.equal(resRetired.status, 403);
    assert.equal((resRetired.body as ErrorBody).error.code, 'FORBIDDEN');
  });

  test('Retired 无待确认记录 → 403；未登记证书/缺身份 → 401', async () => {
    const retired = await plantDevice({ lifecycleStatus: 'Retired', customerName: 'Customer RET CLOSED' });
    const resRetired = await handler()({ identity: { clientCertPem: retired.pem }, requestId: 'req-s13c' });
    assert.equal(resRetired.status, 403);

    const resUnknown = await handler()({ identity: { clientCertPem: fixturePem('unknown') }, requestId: 'req-s14' });
    assert.equal(resUnknown.status, 401);

    const resMissing = await handler()({ requestId: 'req-s15' });
    assert.equal(resMissing.status, 401);
  });

  test('请求体封闭校验：非法 lastSyncTime/未知字段 → 400；省略 body 视为首次同步', async () => {
    const d = await plantDevice({ customerName: 'Customer VAL' });

    const badTs = await handler()({
      identity: { clientCertPem: d.pem },
      body: { lastSyncTime: '2026-08-30 08:00:00' },
      requestId: 'req-s16',
    });
    assert.equal(badTs.status, 400);
    assert.equal((badTs.body as ErrorBody).error.code, 'VALIDATION_FAILED');

    const unknownField = await handler()({
      identity: { clientCertPem: d.pem },
      body: { lastSyncTime: null, deviceId: d.deviceId },
      requestId: 'req-s17',
    });
    assert.equal(unknownField.status, 400);

    const firstSync = await handler()({ identity: { clientCertPem: d.pem }, requestId: 'req-s18' });
    assert.equal(firstSync.status, 200);
    assert.equal(dataOf(firstSync).lastSyncTime, null);

    // 响应不泄露敏感材料（证书包/私钥/明文密码字段）
    const raw = JSON.stringify(firstSync.body);
    assert.ok(!/sync-secret-package|BEGIN CERTIFICATE|privateKey|plainPassword/i.test(raw));
  });
});

describe('契约一致性', () => {
  const REST_DIR = new URL('../../../contracts/rest/', import.meta.url);
  const loadJson = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(name, REST_DIR)), 'utf8'));

  test('DeviceSyncError 错误码与 CT-05 错误码目录一致', () => {
    const catalog = new Map<string, number>(
      (loadJson('error-codes.json').errorCodes as { code: string; httpStatus: number }[]).map((e) => [
        e.code,
        e.httpStatus,
      ]),
    );
    for (const [code, status] of Object.entries(DEVICE_SYNC_ERROR_HTTP_STATUS)) {
      assert.equal(catalog.get(code), status, `${code} 与 CT-05 目录不一致`);
    }
  });

  test('响应字段与 OpenAPI DeviceSyncSnapshot 契约一致（含嵌套域）', async () => {
    const d = await plantDevice({
      customerName: 'Customer CONTRACT',
      operationalStatus: 'Active',
      lastHeartbeatAt: new Date(NOW.getTime() - 60_000),
    });
    await plantLicense(d.deviceId, d.customerId as string, 'Active');
    await plantDeviceUser(d.customerId as string, 'op-contract', { assignTo: d.deviceId });
    await plantConfiguration({ deviceId: d.deviceId }, new Date(NOW.getTime() - DAY_MS));

    const res = await handler()({ identity: { clientCertPem: d.pem }, requestId: 'req-s19' });
    assert.equal(res.status, 200);
    assertOpenApiResponse('syncDevice', res.status, res.body);
  });

  test('sync 模块无任何 AWS 依赖', () => {
    const dir = fileURLToPath(new URL('../src/device/', import.meta.url));
    for (const file of ['sync.ts', 'sync-handler.ts']) {
      const source = readFileSync(`${dir}/${file}`, 'utf8');
      assert.ok(!/@fdp\/aws-clients|@aws-sdk|aws-sdk/.test(source), `${file} 引用了 AWS 客户端`);
    }
  });
});

const checkedCreateDeviceSyncHandler: typeof createDeviceSyncHandler = (deps) =>
  contractHandler('syncDevice', createDeviceSyncHandler(deps));

test('D/T11 R19 authenticated devices pull versioned JSON and only matching receipts advance delivery and application', async () => {
  const model = 'BNX-T11';
  const a = await plantDevice({ model, alias: 'T11-门店设备', lastHeartbeatAt: null });
  const modelConfigId = await plantConfiguration({ model }, new Date(NOW.getTime() - DAY_MS));
  const ownConfigId = await plantConfiguration({ deviceId: a.deviceId }, new Date(NOW.getTime() - DAY_MS));
  const ownSettings = { ...VALID_PAYLOAD, temperatureThreshold: 72.5 };
  const deviceVersionOne = await prisma.configurationVersion.update({
    where: { configurationId_version: { configurationId: ownConfigId, version: 1 } },
    data: { payload: ownSettings, createdAt: new Date(NOW.getTime() - 20_000) },
  });
  await prisma.configurationVersion.update({
    where: { configurationId_version: { configurationId: modelConfigId, version: 1 } },
    data: { createdAt: new Date(NOW.getTime() - 10_000) },
  });

  const b = await plantDevice({ model, lastHeartbeatAt: null });
  const customerId = a.customerId!;
  const contract = await prisma.contract.create({
    data: {
      contractNumber: 'T11-SAMPLE-01',
      name: 'T11 门店服务合约',
      customerId,
      status: 'EFFECTIVE',
      startAt: new Date(NOW.getTime() - DAY_MS),
      endAt: new Date(NOW.getTime() + DAY_MS),
      createdBy: 'fixture',
    },
  });
  await prisma.contractDevice.create({
    data: { contractId: contract.id, deviceId: a.deviceId, customerId, validFrom: contract.startAt },
  });
  await prisma.site.update({ where: { id: a.siteId! }, data: { name: 'T11 门店', region: '华东', subregion: 'T12' } });
  const clientVersion = 't11-host-fixture.1';
  const targets = parseVerifiedDeviceClientTargets(
    JSON.stringify({
      [a.deviceId]: clientVersion,
      [b.deviceId]: clientVersion,
    }),
  );
  assert.equal(parseVerifiedDeviceClientTargets('{ malformed').size, 0);
  assert.equal(parseVerifiedDeviceClientTargets(JSON.stringify([a.deviceId])).size, 0);
  assert.equal(parseVerifiedDeviceClientTargets(JSON.stringify({ '*': clientVersion })).size, 0);
  const protocol = { configurationProtocol: { schemaVersion: 1, clientVersion } };
  const ajv = createAjv();
  const candidatePath = 'configuration/device-sync-configuration-delivery-candidate.openapi.json';
  const contracts = new URL('../../../contracts/', import.meta.url);
  for (const path of ['rest/openapi-base.json', 'rest/device-sync-api.json', candidatePath]) {
    ajv.addSchema(JSON.parse(readFileSync(new URL(path, contracts), 'utf8')), 'https://fdp.test/contracts/' + path);
  }
  const validate = (schema: string) =>
    ajv.compile({
      $ref: 'https://fdp.test/contracts/' + candidatePath + '#/components/schemas/' + schema,
    });
  const validRequest = validate('SyncRequest');
  const validSnapshot = validate('DeviceSyncSnapshot');
  const sync = async (device: PlantedDevice, body: unknown, at = NOW, gate = targets) => {
    const result = await createDeviceSyncHandler({
      client: prisma,
      configurationDeliveryTargets: gate,
      maintenanceSyncIntervalSeconds: MAINTENANCE_SYNC_SECONDS,
      now: () => at,
    })({ identity: { clientCertPem: device.pem }, requestId: 't11-sync', body });
    if (result.status === 200) {
      assert.isTrue(validRequest(body), ajv.errorsText(validRequest.errors));
      assert.isTrue(validSnapshot(result.body), ajv.errorsText(validSnapshot.errors));
    } else {
      assertOpenApiResponse('syncDevice', result.status, result.body);
    }
    return result;
  };

  const legacy = dataOf(await sync(a, {}));
  assert.notProperty(legacy, 'configurationDelivery');
  assert.deepEqual(legacy.configuration, ownSettings);
  for (const options of [
    { configurationProtocol: { schemaVersion: 1, clientVersion: 'different-build' } },
    { configurationProtocol: { schemaVersion: 2, clientVersion } },
  ]) {
    const fallback = dataOf(await sync(a, options));
    assert.notProperty(fallback, 'configurationDelivery');
    assert.equal(fallback.etag, legacy.etag);
  }
  assert.equal(await prisma.configurationDelivery.count({ where: { deviceId: a.deviceId } }), 0);

  const first = await sync(a, protocol);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const snapshot = dataOf(first);
  assert.isTrue(validSnapshot({ ...snapshot, deviceUsersState: 'NOT_READY', deviceUsers: [] }));
  assert.isFalse(validSnapshot({ ...snapshot, deviceUsersState: 'READY', deviceUsers: [] }));
  assert.isFalse(validSnapshot({ ...snapshot, deviceUsersState: 'REVOKED', deviceUsers: [{}] }));
  const delivery = snapshot.configurationDelivery as ConfigurationDeliveryView;
  assert.equal(delivery.schemaVersion, 1);
  assert.equal(delivery.configurationId, ownConfigId);
  assert.deepEqual(delivery.settings, ownSettings);
  assert.deepEqual(delivery.context, {
    alias: 'T11-门店设备',
    site: 'T11 门店',
    region: '华东',
    subregion: 'T12',
    contract: { contractNumber: 'T11-SAMPLE-01', name: 'T11 门店服务合约' },
  });
  assert.deepEqual(snapshot.configuration, ownSettings);
  assert.equal(snapshot.operationalStatus.connectivity, 'OFFLINE');
  assert.notEqual(snapshot.etag, legacy.etag);

  const modelSnapshot = dataOf(await sync(b, { ...protocol, serviceHotlineVersion: 1 }));
  assert.isNull(modelSnapshot.serviceHotline);
  assert.equal(modelSnapshot.configurationDelivery.configurationId, modelConfigId);
  assert.deepEqual(modelSnapshot.configurationDelivery.settings, VALID_PAYLOAD);
  assert.isNull(modelSnapshot.configurationDelivery.context.contract);
  assert.notEqual(modelSnapshot.configurationDelivery.deliveryId, delivery.deliveryId);

  const receipt = { deliveryId: delivery.deliveryId, configurationId: ownConfigId, version: 1 };
  const receiptBody = (status: 'RECEIVED' | 'APPLIED') => ({
    ...protocol,
    configurationReceipt: { ...receipt, status },
  });
  const read = () => prisma.configurationDelivery.findUniqueOrThrow({ where: { id: delivery.deliveryId } });
  const next = new Date(NOW.getTime() + 1_000);
  const after = new Date(NOW.getTime() + 2_000);
  assert.equal((await sync(a, { ...protocol, lastSyncTime: next.toISOString() }, next)).status, 200);
  assert.isNull((await read()).receivedAt, 'legacy timestamp must not confirm configuration');
  assert.equal((await sync(b, receiptBody('APPLIED'), next)).status, 409, 'certificate identity must match');
  assert.equal(
    (await sync(a, { ...protocol, configurationReceipt: { ...receipt, version: 2, status: 'APPLIED' } }, next)).status,
    409,
  );
  assert.equal((await sync(a, { configurationReceipt: { ...receipt, status: 'APPLIED' } }, next)).status, 400);
  assert.equal((await sync(a, { ...protocol, configurationReceipt: { ...receipt, status: 'OK' } }, next)).status, 400);
  assert.isNull((await read()).receivedAt);

  assert.equal((await sync(a, receiptBody('RECEIVED'), next)).status, 200);
  assert.equal((await read()).receivedAt?.toISOString(), next.toISOString());
  assert.isNull((await read()).appliedAt);
  const retries = await Promise.all([sync(a, receiptBody('APPLIED'), after), sync(a, receiptBody('APPLIED'), after)]);
  assert.deepEqual(
    retries.map(({ status }) => status),
    [200, 200],
  );
  assert.equal((await read()).receivedAt?.toISOString(), next.toISOString());
  assert.equal((await read()).appliedAt?.toISOString(), after.toISOString());

  const admin = createAdminConfigurationHandlers({ client: prisma, now: () => after });
  const actor = {
    actorId: 't11-fixture',
    username: 't11-fixture',
    actorType: 'platform',
    roles: ['PlatformSuperAdmin'],
    customerId: null,
    tokenUse: 'access',
  } as const;
  const adminReq = (configurationId: string, version = 1) => ({
    actor,
    requestId: 't11-admin',
    headers: {},
    params: { configurationId, version: String(version) },
  });
  const state = await admin.versionStatus(adminReq(ownConfigId));
  assertOpenApiResponse('getConfigurationVersionStatus', state.status, state.body);
  const target = dataOf(state).data.targets[0];
  assert.equal(target.deviceId, a.deviceId);
  assert.equal(target.notificationStatus, 'NOT_QUEUED', 'offline pull does not imply any notification');
  assert.equal(target.delivery.appliedAt, after.toISOString());
  const effective = await admin.effectiveDevices(adminReq(modelConfigId));
  assertOpenApiResponse('listEffectiveConfigurationDevices', effective.status, effective.body);
  const rowA = dataOf(effective).data.find((row: { deviceId: string }) => row.deviceId === a.deviceId);
  const rowB = dataOf(effective).data.find((row: { deviceId: string }) => row.deviceId === b.deviceId);
  assert.equal(rowA.deviceAppliedConfiguration.configurationId, ownConfigId);
  assert.isNull(rowB.deviceAppliedConfiguration);

  await prisma.site.update({ where: { id: a.siteId! }, data: { subregion: 'T12-修订' } });
  const changed = dataOf(await sync(a, protocol, new Date(after.getTime() + 1_000))).configurationDelivery;
  assert.notEqual(changed.deliveryId, delivery.deliveryId);
  assert.equal(changed.context.subregion, 'T12-修订');
  const revised = dataOf(await admin.effectiveDevices(adminReq(ownConfigId))).data[0];
  assert.equal(revised.configurationDelivery.deliveryId, changed.deliveryId);
  assert.isNull(revised.deviceAppliedConfiguration, 'old JSON receipt cannot prove new derived context');

  const scoped = (deviceId: string, body?: unknown, versionId?: string) => ({
    actor,
    headers: {},
    requestId: 't11-editor',
    params: { deviceId, ...(versionId ? { versionId } : {}) },
    body,
  });
  const newer = await admin.createDeviceVersion(
    scoped(a.deviceId, { payload: { ...ownSettings, heartbeatInterval: 120 } }),
  );
  assert.equal(newer.status, 201);
  const v2 = dataOf(newer).data;
  assert.equal((await admin.publishDeviceVersion(scoped(b.deviceId, {}, v2.versionId))).status, 404);
  const publish = await admin.publishDeviceVersion(scoped(a.deviceId, { reason: '本地更新' }, v2.versionId));
  assert.equal(publish.status, 200);
  assert.deepEqual(dataOf(publish).data.notifiedDeviceIds, [a.deviceId]);
  const notice = await prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: v2.versionId } });
  assert.equal(notice.status, 'PENDING');
  assert.notProperty(dataOf(await admin.versionStatus(adminReq(ownConfigId, 2))).data.targets[0], 'delivery');
  const changedReceipt = {
    ...protocol,
    configurationReceipt: { ...receipt, deliveryId: changed.deliveryId, status: 'APPLIED' },
  };
  await prisma.$executeRawUnsafe(`CREATE FUNCTION t11_fail_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'controlled delivery failure'; END $$`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER t11_fail_delivery BEFORE INSERT ON configuration_deliveries
    FOR EACH ROW EXECUTE FUNCTION t11_fail_delivery()`);
  try {
    assert.equal((await sync(a, changedReceipt, new Date(after.getTime() + 2_000))).status, 500);
    const unconfirmed = await prisma.configurationDelivery.findUniqueOrThrow({ where: { id: changed.deliveryId } });
    assert.isNull(unconfirmed.receivedAt);
    assert.isNull(unconfirmed.appliedAt);
    assert.equal(await prisma.configurationDelivery.count({ where: { deviceId: a.deviceId } }), 2);
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER t11_fail_delivery ON configuration_deliveries');
    await prisma.$executeRawUnsafe('DROP FUNCTION t11_fail_delivery()');
  }
  const updated = dataOf(await sync(a, changedReceipt, new Date(after.getTime() + 2_000))).configurationDelivery;
  assert.equal(updated.version, 2);
  assert.equal(updated.settings.heartbeatInterval, 120);
  assert.isNull(dataOf(await admin.effectiveDevices(adminReq(ownConfigId))).data[0].deviceAppliedConfiguration);

  const editorResponse = await admin.deviceEditor(scoped(a.deviceId));
  assertOpenApiResponse('getDeviceConfigurationEditor', 200, editorResponse.body);
  const editor: DeviceConfigurationEditorView = dataOf(editorResponse).data;
  assert.equal(editor.effective?.version, 2);
  const versionOnes = editor.versions.filter(({ version }) => version === 1);
  assert.deepEqual(
    versionOnes.map(({ configurationId, source }) => [configurationId, source]),
    [
      [modelConfigId, 'MODEL'],
      [ownConfigId, 'DEVICE'],
    ],
  );
  assert.deepEqual(versionOnes[0]?.payload, VALID_PAYLOAD);
  const original = editor.versions.find(({ versionId }) => versionId === deviceVersionOne.id);
  assert.ok(original);
  assert.deepEqual(original.payload, ownSettings);
  const rollback = await admin.createDeviceVersion(scoped(a.deviceId, { payload: original.payload }));
  assert.equal(rollback.status, 201);
  assert.equal(
    (await admin.publishDeviceVersion(scoped(a.deviceId, { reason: '恢复历史版本' }, dataOf(rollback).data.versionId)))
      .status,
    200,
  );
  const restored = dataOf(await sync(a, protocol, new Date(after.getTime() + 3_000)));
  assert.equal(restored.configurationDelivery.version, 3);
  assert.deepEqual(restored.configurationDelivery.settings, ownSettings);
  assert.equal(
    dataOf(await sync(b, protocol, new Date(after.getTime() + 3_000))).configurationDelivery.configurationId,
    modelConfigId,
  );
  const disabled = dataOf(await sync(a, receiptBody('APPLIED'), new Date(after.getTime() + 4_000), new Map()));
  assert.notProperty(disabled, 'configurationDelivery');
  assert.deepEqual(disabled.configuration, ownSettings);
  assert.equal((await read()).appliedAt?.toISOString(), after.toISOString());
});

test('CP-08 / CP-12 首次交接、CP-09 改密后全量拉取、离线连续轮换、重复同步、同客户设备隔离与交付证据', async () => {
  const target = await plantDevice();
  const customerId = target.customerId!;
  const peer = await plantDevice({ customerId });
  const actor = {
    actorId: 'cp09-admin',
    username: 'cp09-admin',
    actorType: 'customer',
    roles: ['CustomerAdmin'],
    customerId,
    tokenUse: 'access',
  } as const;
  const request = { actor, requestId: 'cp09-admin', headers: {}, query: { scopeDeviceId: target.deviceId } };
  const admin = createAdminDeviceUserHandlers({ client: prisma, now });
  const assertSafe = (value: unknown) => {
    assert.isFalse(
      /cp09-private-|passwordHash|\$argon2id\$|"password"\s*:/i.test(JSON.stringify(value)),
      'management data must not contain credentials',
    );
  };
  for (const device of [target, peer]) {
    await prisma.device.update({ where: { id: device.deviceId }, data: { deviceUserState: 'NOT_READY' } });
  }
  const setup = async (device: PlantedDevice, role: string, suffix: string) => {
    const account = await prisma.deviceUser.findUniqueOrThrow({
      where: { fixedDeviceId_username: { fixedDeviceId: device.deviceId, username: role } },
    });
    const result = await admin.update({
      ...request,
      params: { deviceUserId: account.id },
      headers: { 'If-Match': '1' },
      query: { scopeDeviceId: device.deviceId },
      body: { password: 'cp09-private-' + suffix, reason: '首次设置' },
    });
    assert.equal(result.status, 200);
    assertSafe(result.body);
    assertOpenApiResponse('updateDeviceUser', 200, result.body);
    return account.id;
  };
  const first = await setup(target, 'admin', 'morning');
  const other = await setup(peer, 'admin', 'peer');
  const peerOperator = await setup(peer, 'operator', 'peer-operator');
  const params = { deviceUserId: first };
  const detail = async () => {
    const result = await admin.detail({ ...request, params });
    assert.equal(result.status, 200);
    assertSafe(result.body);
    const { data } = result.body as { data: DeviceUserDetailView };
    assert.lengthOf(data.syncStates, 1);
    const state = data.syncStates[0]!;
    assert.equal(state.deviceApplyStatus, 'NOT_REPORTED');
    return state;
  };
  const rotate = async (version: number, status = 200) => {
    const result = await admin.update({
      ...request,
      params,
      headers: { 'If-Match': String(version) },
      body: { password: 'cp09-private-v' + (version + 1), reason: '定期轮换' },
    });
    assert.equal(result.status, status);
    assertSafe(result.body);
    if (status === 200) assert.equal(dataOf(result).data.version, version + 1);
  };
  let at = NOW.getTime();
  const sync = checkedCreateDeviceSyncHandler({
    client: prisma,
    now: () => new Date(at),
    maintenanceSyncIntervalSeconds: MAINTENANCE_SYNC_SECONDS,
  });
  const pull = async (device: PlantedDevice, lastSyncTime?: string) => {
    at += 1000;
    const res = await sync({
      identity: { clientCertPem: device.pem },
      requestId: 'cp09-sync',
      body: lastSyncTime ? { lastSyncTime } : {},
    });
    assert.equal(res.status, 200);
    const snapshot = res.body as DeviceSyncSnapshot;
    assert.isFalse(JSON.stringify(snapshot).includes('cp09-private-'));
    return snapshot;
  };
  const boot = await deviceLoginFixture(target.deviceId);
  let app = boot();
  const pendingPair = await pull(target);
  assert.isFalse(app.apply(pendingPair));
  const invalidWrite = await sync({
    identity: { clientCertPem: target.pem },
    requestId: 'cp12-reject',
    body: { password: 'local-fixture-admin' },
  });
  assert.equal(invalidWrite.status, 400);
  assert.notInclude(JSON.stringify(invalidWrite.body), 'local-fixture-admin');
  assert.equal(pendingPair.deviceUsersState, 'NOT_READY');
  assert.deepEqual(pendingPair.deviceUsers, []);
  assert.equal(await prisma.deviceUserSyncReceipt.count({ where: { deviceId: target.deviceId } }), 0);
  const second = await setup(target, 'operator', 'evening');
  const messages: { topic: string; payload: string; qos: number }[] = [];
  const publisher = createNotificationPublisher({
    client: prisma,
    batchSize: 500,
    sender: {
      async publish(message) {
        messages.push(message);
      },
    },
  });
  await publisher.publishPendingBatch();
  messages.length = 0;
  const original = await pull(target);
  const unchanged = await pull(peer);
  assert.sameMembers(
    unchanged.deviceUsers.map((u) => u.userId),
    [other, peerOperator],
  );
  const [one, two] = [original.deviceUsers[0]!, original.deviceUsers[1]!];
  for (const records of [
    [],
    [one],
    [one, { ...two, role: one.role! }],
    [one, { ...two, userId: one.userId }],
    [one, { ...two, passwordHash: 'invalid' }],
    [one, { ...two, username: one.username }],
  ]) {
    assert.isFalse(app.apply({ ...original, deviceUsers: records }));
  }
  assert.isFalse(app.apply(unchanged));
  assert.isFalse(app.apply({ ...original, assignment: null }));
  assert.isFalse(app.apply(original, true));
  app = boot();
  assert.equal(app.phase(), 'INITIAL');
  for (const role of ['admin', 'operator'] as const) assert.isTrue(await app.login(role, 'local-fixture-' + role));
  assert.isTrue(app.apply(original));
  assert.isFalse(app.active('admin'));
  assert.isFalse(app.active('operator'));
  app = boot();
  assert.equal(app.phase(), 'CLOUD');
  for (const role of ['admin', 'operator'] as const) assert.isFalse(await app.login(role, 'local-fixture-' + role));
  assert.isTrue(await app.login('admin', 'cp09-private-morning'));
  assert.isTrue(await app.login('operator', 'cp09-private-evening'));
  const verifier = (snapshot: DeviceSyncSnapshot, id: string) =>
    snapshot.deviceUsers.find((u) => u.userId === id)!.passwordHash;
  assert.isTrue(await verifyDeviceUserPassword(verifier(original, first), 'cp09-private-morning'));
  assert.equal(original.deviceUsersState, 'READY');
  assert.sameMembers(
    original.deviceUsers.map((u) => u.role),
    ['admin', 'operator'],
  );
  assert.isTrue(original.deviceUsers.every((u) => u.role === u.username));
  await rotate(2);
  const pending = await detail();
  assert.equal(pending.notificationStatus, 'PENDING');
  assert.equal(pending.snapshotStatus, 'NOT_SERVED');
  const batch = await publisher.publishPendingBatch();
  assert.equal(batch.failed + batch.retried, 0);
  assert.lengthOf(messages, 1);
  assert.equal(messages[0]!.topic, 'bnx/device/' + target.deviceId + '/notification');
  assert.equal(messages[0]!.qos, 1);
  assert.deepEqual(JSON.parse(messages[0]!.payload).data, { type: 'USERS_CHANGED', action: 'SYNC' });
  assertSafe(messages);
  const published = await detail();
  assert.equal(published.notificationStatus, 'PUBLISHED');
  assert.equal(published.snapshotStatus, 'NOT_SERVED');
  const full = await pull(target, original.snapshotAt);
  assert.notEqual(full.etag, original.etag);
  const checkFull = (snapshot: DeviceSyncSnapshot) => {
    assert.sameMembers(
      snapshot.deviceUsers.map((u) => u.userId),
      [first, second],
    );
    assert.isTrue(verifier(snapshot, second) === verifier(original, second), 'unchanged account keeps its verifier');
  };
  checkFull(full);
  assert.isTrue(app.apply(full));
  assert.isFalse(app.active('admin'));
  assert.isTrue(app.active('operator'));
  assert.isFalse(await app.login('admin', 'cp09-private-morning'));
  assert.isTrue(await verifyDeviceUserPassword(verifier(full, first), 'cp09-private-v3'));
  assert.isFalse(await verifyDeviceUserPassword(verifier(full, first), 'cp09-private-morning'));
  assert.isTrue(await verifyDeviceUserPassword(verifier(full, second), 'cp09-private-evening'));
  assert.equal((await detail()).snapshotStatus, 'SERVED');

  // 中间不执行发布和设备拉取，过期版本的写入也不能覆盖新密码。
  await rotate(3);
  await rotate(4);
  await rotate(3, 409);
  const offline = await detail();
  assert.equal(offline.entityVersion, 5);
  assert.equal(offline.snapshotStatus, 'NOT_SERVED');
  app = boot();
  assert.isTrue(await app.login('admin', 'cp09-private-v3'));
  const resumed = await pull(target, full.snapshotAt);
  assert.isTrue(app.apply(resumed));
  assert.isFalse(app.apply(full));
  assert.isFalse(await app.login('admin', 'cp09-private-v3'));
  assert.isTrue(await app.login('admin', 'cp09-private-v5'));
  checkFull(resumed);
  assert.notEqual(resumed.etag, full.etag);
  const current = verifier(resumed, first);
  for (const suffix of ['morning', 'v3', 'v4', 'v5']) {
    assert.equal(await verifyDeviceUserPassword(current, 'cp09-private-' + suffix), suffix === 'v5');
  }
  const served = await detail();
  assert.equal(served.deliveredEntityVersion, 5);
  assert.equal(served.notificationStatus, 'PENDING');
  assert.equal(served.snapshotStatus, 'SERVED');
  await publisher.publishPendingBatch();
  const repeated = await pull(target, resumed.snapshotAt);
  checkFull(repeated);
  assert.equal(repeated.etag, resumed.etag);
  assert.isTrue(verifier(repeated, first) === current);
  const confirmed = await detail();
  assert.equal(confirmed.snapshotStatus, 'ACKNOWLEDGED');
  assert.equal(confirmed.deliveredEntityVersion, 5);
  assert.equal(confirmed.deviceReportedLastSyncAt, resumed.snapshotAt);
  assert.equal((await pull(peer, unchanged.snapshotAt)).etag, unchanged.etag);
  assert.lengthOf(messages, 3);
  assert.isTrue(messages.every((m) => m.topic === 'bnx/device/' + target.deviceId + '/notification'));
  const receipts = await prisma.deviceUserSyncReceipt.findMany({
    where: { deviceUserId: first },
    orderBy: { entityVersion: 'asc' },
  });
  assert.deepEqual(
    receipts.map((r) => r.entityVersion),
    [2, 3, 5],
  );
  const audit = await prisma.auditLog.findMany({ where: { customerId, objectType: 'deviceUser' } });
  assert.lengthOf(
    audit.filter((row) => row.action === 'device.user.update' && row.result === 'SUCCESS'),
    7,
  );
  assertSafe(audit);
  assertSafe(await prisma.outboxEvent.findMany({ where: { aggregateId: { in: [first, second, other] } } }));
  const list = await admin.list(request);
  assert.equal(list.status, 200);
  assert.lengthOf(dataOf(list).data, 2);
  assertSafe(list.body);
  // 用内存接收端验证日志中间件对嵌套验证材料及改密请求的脱敏。
  const capture = (value: unknown) => {
    const output = JSON.stringify(value);
    assert.isFalse(/cp09-private-|\$argon2id\$/.test(output));
    assert.equal(output.split('[REDACTED]').length - 1, 3);
  };
  createRedactingLogger({ debug: capture, info: capture, warn: capture, error: capture }).info({
    password: 'cp09-private-v5',
    deviceUsers: repeated.deviceUsers,
  });

  // A transferred device immediately receives an explicit revocation, even before the new pair is set.
  const next = await plantDevice();
  await prisma.device.update({
    where: { id: target.deviceId },
    data: { customerId: next.customerId, siteId: next.siteId },
  });
  const revoked = await pull(target);
  assert.equal(revoked.deviceUsersState, 'REVOKED');
  assert.deepEqual(revoked.deviceUsers, []);
  assert.isTrue(app.apply(revoked));
  app = boot();
  assert.equal(app.phase(), 'REVOKED');
  assert.isFalse(app.apply(repeated));
  assert.isFalse(await app.login('admin', 'cp09-private-v5'));
  assert.isFalse(await app.login('operator', 'local-fixture-operator'));
  assert.isTrue(
    (await prisma.deviceUser.findMany({ where: { fixedDeviceId: target.deviceId } })).every(
      (u) => u.passwordHash === null,
    ),
  );
  assert.equal((await admin.detail({ ...request, params })).status, 404);
  const unassigned = await plantDevice({ withAssignment: false });
  await prisma.device.update({ where: { id: unassigned.deviceId }, data: { deviceUserState: 'NOT_READY' } });
  const noCustomer = await pull(unassigned);
  assert.equal(noCustomer.deviceUsersState, 'NOT_READY');
  assert.deepEqual(noCustomer.deviceUsers, []);
});

test('CP-10 Sync resolves the assigned hotline, clears offline caches and preserves the pre-0.21 wire shape', async () => {
  const a = await plantDevice({ lifecycleStatus: 'Assigned' });
  const peer = await plantDevice({ customerId: a.customerId!, lifecycleStatus: 'Suspended' });
  const b = await plantDevice();
  const unassigned = await plantDevice({ withAssignment: false });
  const retired = await plantDevice({ lifecycleStatus: 'Retired' });
  const sample = [a, peer, b, unassigned, retired];
  const actor = {
    actorId: 'cp10',
    username: 'operator',
    actorType: 'platform',
    roles: ['PlatformOperator'],
    customerId: null,
    tokenUse: 'access',
  } as const;
  const h = createAdminSettingsHandlers({ client: prisma, now });
  const messages: { topic: string; payload: string; qos: number }[] = [];
  const publisher = createNotificationPublisher({
    client: prisma,
    batchSize: 500,
    sender: {
      async publish(m) {
        messages.push(m);
      },
    },
  });
  const drain = async (targets: PlantedDevice[], type = 'CONFIG_CHANGED') => {
    messages.length = 0;
    await publisher.publishPendingBatch();
    const topic = (d: PlantedDevice) => 'bnx/device/' + d.deviceId + '/notification';
    const ours = messages.filter((m) => sample.some((d) => m.topic === topic(d)));
    assert.sameMembers(
      ours.map((m) => m.topic),
      targets.map(topic),
    );
    for (const m of ours) {
      assert.deepEqual(JSON.parse(m.payload).data, { type, action: 'SYNC' });
      assert.equal(m.qos, 1);
    }
  };
  await drain([]);
  const site = await prisma.site.update({ where: { id: a.siteId! }, data: { contactPhone: '+12025550199' } });
  const set = async (customerId: string | null, phone: string | null, version: number) => {
    const res = await h.updateServiceHotline({
      headers: {},
      actor,
      requestId: 'cp10',
      body: { customerId, phone, version },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assertOpenApiResponse('updateServiceHotline', 200, res.body);
    return dataOf(res).data;
  };
  const pull = async (device: PlantedDevice, body: Record<string, unknown> = { serviceHotlineVersion: 1 }) => {
    const res = await handler()({ requestId: 'cp10-sync', identity: { clientCertPem: device.pem }, body });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body as DeviceSyncSnapshot;
  };
  const legacySchema = JSON.parse(
    readFileSync(new URL('../../../contracts/testing/baselines/0.20.0.json', import.meta.url), 'utf8'),
  ).rest.syncDevice.responses['200'].content['application/json'].schema;
  const acceptsOld = createAjv().compile(legacySchema);
  const legacy = await pull(a, {});
  assert.isTrue(acceptsOld(legacy));
  assert.notProperty(legacy, 'serviceHotline');
  const initial = await pull(a);
  assert.isNull(initial.serviceHotline);
  for (const serviceHotlineVersion of [null, 0, '1', 2]) {
    assert.equal(
      (
        await handler()({
          requestId: 'cp10-version',
          identity: { clientCertPem: a.pem },
          body: { serviceHotlineVersion },
        })
      ).status,
      400,
    );
  }
  const common = '+12025550100',
    custom = '+442079460123',
    newDefault = '+12025550101';
  await set(null, common, 0);
  await drain([a, peer, b, unassigned]);
  const defaultSnapshot = await pull(a);
  assert.equal(defaultSnapshot.serviceHotline, common);
  assert.notEqual(defaultSnapshot.etag, initial.etag);
  assert.equal((await pull(unassigned)).serviceHotline, common);
  // An explicit override equal to the default changes inheritance only.
  await set(a.customerId, common, 0);
  await drain([]);
  assert.equal((await pull(a)).etag, defaultSnapshot.etag);
  await set(null, newDefault, 1);
  await drain([b, unassigned]);
  const other = await pull(b);
  assert.equal(other.serviceHotline, newDefault);
  await set(a.customerId, custom, 1);
  await drain([a, peer]);
  assert.equal((await pull(b)).etag, other.etag);
  const own = await pull(a);
  assert.equal(own.serviceHotline, custom);
  assert.equal((await pull(a)).etag, own.etag);
  const unchanged = await pull(a, { lastSyncTime: legacy.snapshotAt });
  assert.isTrue(acceptsOld(unchanged));
  assert.notProperty(unchanged, 'serviceHotline');
  assert.equal(unchanged.etag, legacy.etag);
  assert.deepEqual(unchanged.configuration, legacy.configuration);
  assert.deepEqual(unchanged.deviceUsers, legacy.deviceUsers);
  assert.deepEqual(await prisma.site.findUnique({ where: { id: site.id } }), site);
  // Transfer through the real service. The existing event is sufficient to trigger a new snapshot.
  await assignDevice(
    prisma,
    actor,
    { deviceId: a.deviceId, customerId: b.customerId!, siteId: b.siteId!, reason: 'CP-10' },
    now,
  );
  await drain([a], 'ASSIGNMENT_CHANGED');
  assert.equal((await pull(a)).serviceHotline, newDefault);
  // Model a persistent About-page cache. An absent field is not a deletion instruction.
  const cache = new Map<string, string>();
  const applySnapshot = (snapshot: DeviceSyncSnapshot) => {
    if (snapshot.serviceHotline === null) cache.delete('serviceHotline');
    else if (snapshot.serviceHotline !== undefined) cache.set('serviceHotline', snapshot.serviceHotline);
  };
  const about = () => cache.get('serviceHotline') ?? null;
  applySnapshot(await pull(peer));
  assert.equal(about(), custom);
  const fallback = await set(peer.customerId, null, 2);
  assert.equal(fallback.effectivePhone, newDefault);
  await drain([peer]);
  const cachedPeer = await pull(peer);
  applySnapshot(cachedPeer);
  assert.equal(about(), newDefault);
  // Go offline and miss both the edit and the clear.
  await set(null, '+12025550102', 2);
  await drain([a, peer, b, unassigned]);
  await set(null, null, 3);
  await drain([a, peer, b, unassigned]);
  assert.equal(about(), newDefault);
  const reconnected = await pull(peer, { serviceHotlineVersion: 1, lastSyncTime: cachedPeer.snapshotAt });
  assert.isNull(reconnected.serviceHotline);
  applySnapshot(reconnected);
  assert.isNull(about());
  assert.isFalse(cache.has('serviceHotline'));
  assert.isNull((await pull(a)).serviceHotline);
  const repeated = await pull(peer);
  assert.equal(repeated.etag, reconnected.etag);
  applySnapshot(repeated);
  assert.isNull(about());
});

test('CP-11 Sync isolates purchase and lease by active assignment and clears stale About values', async () => {
  const a = await plantDevice({ lifecycleStatus: 'Assigned' });
  const b = await plantDevice({ customerId: a.customerId! });
  const unassigned = await plantDevice({ withAssignment: false });
  const other = await plantDevice();
  const actor = {
    actorId: 'cp11',
    username: 'operator',
    actorType: 'platform',
    roles: ['PlatformOperator'],
    customerId: null,
    tokenUse: 'access',
  } as const;
  const h = createAdminDeviceAssignmentHandlers({ client: prisma, now });
  const pull = async (d: PlantedDevice, body: Record<string, unknown> = { customerTypeVersion: 1 }) => {
    const response = await handler()({ identity: { clientCertPem: d.pem }, requestId: 'cp11-sync', body });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body as DeviceSyncSnapshot;
  };
  const initial = await pull(a);
  const legacy = await pull(a, { serviceHotlineVersion: 1 });
  assert.notProperty(legacy, 'customerType');
  const acceptsLegacy = createAjv().compile(
    JSON.parse(readFileSync(new URL('../../../contracts/testing/baselines/0.21.0.json', import.meta.url), 'utf8')).rest
      .syncDevice.responses['200'].content['application/json'].schema,
  );
  assert.isTrue(acceptsLegacy(legacy));
  assert.isNull(initial.customerType);
  assert.isNull((await pull(unassigned)).customerType);
  for (const customerTypeVersion of [0, '1', 2, null]) {
    assert.equal(
      (
        await handler()({
          identity: { clientCertPem: a.pem },
          requestId: 'cp11-invalid',
          body: { customerTypeVersion },
        })
      ).status,
      400,
    );
  }
  const set = async (d: PlantedDevice, snapshot: DeviceSyncSnapshot, customerType: string | null) => {
    const res = await h.assign({
      actor,
      requestId: 'cp11',
      params: { deviceId: d.deviceId },
      headers: {},
      body: {
        assignmentId: snapshot.assignment!.assignmentId,
        expectedCustomerType: snapshot.customerType,
        customerType,
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  };
  const beforeB = await pull(b);
  const sent: { topic: string; payload: string; qos: number }[] = [];
  const publisher = createNotificationPublisher({
    client: prisma,
    batchSize: 500,
    sender: {
      async publish(message) {
        sent.push(message);
      },
    },
  });
  await publisher.publishPendingBatch();
  sent.length = 0;
  await set(a, initial, 'Purchased');
  await set(a, initial, 'Purchased');
  await publisher.publishPendingBatch();
  assert.lengthOf(sent, 1);
  assert.equal(sent[0]!.topic, 'bnx/device/' + a.deviceId + '/notification');
  assert.equal(sent[0]!.qos, 1);
  assert.deepEqual(JSON.parse(sent[0]!.payload).data, { type: 'ASSIGNMENT_CHANGED', action: 'SYNC' });
  assert.equal((await pull(b)).etag, beforeB.etag);
  await set(b, beforeB, 'Leased');
  const bought = await pull(a, { customerTypeVersion: 1, lastSyncTime: initial.snapshotAt });
  assert.equal(bought.customerType, 'Purchased');
  assert.notEqual(bought.etag, initial.etag);
  assert.equal((await pull(a)).etag, bought.etag);
  assert.equal((await pull(a, { serviceHotlineVersion: 1 })).etag, legacy.etag);
  const leased = await pull(b, { serviceHotlineVersion: 1, customerTypeVersion: 1 });
  assert.equal(leased.customerType, 'Leased');
  assert.property(leased, 'serviceHotline');
  await set(b, leased, null);
  assert.isNull((await pull(b)).customerType);
  await assignDevice(
    prisma,
    actor,
    { deviceId: a.deviceId, customerId: other.customerId!, siteId: other.siteId! },
    now,
  );
  const reconnected = await pull(a, { customerTypeVersion: 1, lastSyncTime: bought.snapshotAt });
  assert.equal(reconnected.assignment?.customerId, other.customerId);
  assert.isNull(reconnected.customerType);
  assert.notEqual(reconnected.etag, bought.etag);
});
