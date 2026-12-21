/**
 * BE-DASH-01 管理后台总览聚合 API 验收（PGlite 真实 PostgreSQL + 全部 migration）。
 *
 * 验收基准覆盖（固定 10 设备 Fixture）：
 * - Contract/在线率/授权/ESG 指标可复算：有效 Contract（EFFECTIVE+EXPIRING_SOON，
 *   DRAFT/EXPIRED/TERMINATED 不计）、online（lastHeartbeatAt ≤ 10 分钟）/total/onlineRatePct、
 *   licenseStatus 分布（无状态行 → NONE）、今日上海自然日 ESG 求和；
 * - 最新告警排序稳定：ACTIVE 限定、detectedTime 倒序 + id 决胜、固定 5 条；
 * - 无数据返回 0 而非错误：空 Customer → total/rate/ESG/Contract 全 0、告警与卡片空数组；
 * - Customer 汇总不串线：Customer actor 仅见自身 Customer 的全部指标；
 * - 卡片动作与 BE-CMD-01 权限矩阵一致：无 command:send（CustomerViewer）→ 全部
 *   FORBIDDEN；设备状态门（Maintenance/Retired/Suspended）→ DEVICE_* 原因码；
 *   动作仅描述不执行；四轴分离（lifecycle/operational/connectivity/license 独立字段）；
 * - 权限：dashboard:read 全角色（Viewer 200）；无 actor → 401。
 */
import { afterAll, beforeAll, describe, test } from 'vitest';
import { assert } from 'vitest';
import type { PrismaClient } from '@fdp/database';
import type { ActorContext } from '@fdp/auth';
import { COMMAND_CATALOG } from '@fdp/domain';
import {
  createAdminDashboardHandlers,
  createAdminDeviceConsoleHandlers,
  createAdminDeviceHandlers,
} from '../src/index.js';
import { assertOpenApiResponse } from './openapi-response.js';
import type { AdminHttpRequest, DashboardDeps } from '../src/index.js';
import { createTestDb } from './helpers.js';

let pg: Awaited<ReturnType<typeof createTestDb>>['pg'];
let prisma: InstanceType<typeof PrismaClient>;

const NOW = new Date('2026-09-05T12:00:00Z');
const TODAY_UTC = new Date(Date.UTC(2026, 8, 5));
const YESTERDAY_UTC = new Date(Date.UTC(2026, 8, 4));

const superAdmin: ActorContext = {
  actorId: 'sub-dash-super',
  username: 'super',
  actorType: 'platform',
  roles: ['PlatformSuperAdmin'],
  customerId: null,
  tokenUse: 'access',
};

const viewer = (customerId: string): ActorContext => ({
  actorId: `sub-viewer-${customerId.slice(0, 8)}`,
  username: 'viewer',
  actorType: 'customer',
  roles: ['CustomerViewer'],
  customerId,
  tokenUse: 'access',
});

const customerAdmin = (customerId: string): ActorContext => ({
  ...viewer(customerId),
  roles: ['CustomerAdmin'],
});

beforeAll(async () => {
  ({ pg, prisma } = await createTestDb());
}, 60_000);

afterAll(async () => {
  await prisma.$disconnect();
  await pg.close();
});

const deps = (): DashboardDeps => ({ client: prisma, now: () => NOW });

const req = (actor: ActorContext | undefined): AdminHttpRequest => ({
  actor,
  headers: {},
  requestId: `req-${Math.random()}`,
});

type DataBody = { data: any; meta: Record<string, any> };

let customerAId: string;
let customerBId: string;
let customerCId: string; // 空 Customer（无数据 → 0）
const deviceIdsA: string[] = [];

async function plantDevice(
  id: string,
  customerId: string | null,
  lifecycleStatus = 'Active',
  firmware: string | null = 'FW-1.0',
  serialNumber = `SN-${id}`,
): Promise<void> {
  await prisma.device.create({
    data: {
      id,
      serialNumber,
      model: 'BNX-100',
      hardwareVersion: 'HW1.0',
      manufacturer: 'Hiddenjoy',
      manufactureDate: new Date('2026-01-01T00:00:00Z'),
      lifecycleStatus,
      customerId,
      firmwareVersion: firmware,
    },
  });
}

async function plantState(
  deviceId: string,
  customerId: string,
  options: {
    lastHeartbeatAt?: Date | null;
    operationalStatus?: string;
    licenseStatus?: string;
    firmwareVersion?: string | null;
    signalStrength?: number;
    networkType?: string;
  } = {},
): Promise<void> {
  await prisma.deviceLatestState.create({
    data: {
      deviceId,
      customerId,
      lastHeartbeatAt:
        options.lastHeartbeatAt === undefined ? new Date(NOW.getTime() - 5 * 60_000) : options.lastHeartbeatAt,
      operationalStatus: options.operationalStatus ?? 'Active',
      licenseStatus: options.licenseStatus ?? 'Active',
      firmwareVersion: options.firmwareVersion === undefined ? 'FW-1.1' : options.firmwareVersion,
      signalStrength: options.signalStrength ?? -70,
      networkType: options.networkType ?? '4G',
    },
  });
}

async function plantContract(
  customerId: string,
  name: string,
  status: string,
  startAt: Date,
  endAt: Date,
): Promise<void> {
  await prisma.contract.create({
    data: {
      contractNumber: `CT-${name}`,
      name,
      customerId,
      status,
      startAt,
      endAt,
      createdBy: 'fixture',
    },
  });
}

async function plantAlarm(
  customerId: string,
  deviceId: string,
  code: string,
  detectedTime: Date,
  status = 'ACTIVE',
): Promise<string> {
  const row = await prisma.alarm.create({
    data: { deviceId, customerId, code, category: 'PROCESS', severity: 'WARNING', status, detectedTime },
  });
  return row.id;
}

async function plantEsg(
  deviceId: string,
  customerId: string,
  summaryDate: Date,
  carbon: number,
  power: number,
  feeding: number,
): Promise<void> {
  await prisma.esgDailySummary.create({
    data: {
      deviceId,
      customerId,
      summaryDate,
      carbonReductionKg: carbon,
      powerConsumptionKwh: power,
      feedingWeightKg: feeding,
    },
  });
}

async function plantRemoteControlLicense(
  deviceId: string,
  customerId: string,
  status: string,
  options: { expired?: boolean; enabled?: boolean; entitlementCode?: 'REMOTE_CONTROL' | 'OTA_UPDATE' } = {},
): Promise<void> {
  const license = await prisma.license.create({
    data: {
      deviceId,
      customerId,
      status,
      validFrom: new Date(NOW.getTime() - 86_400_000),
      validTo: options.expired ? new Date(NOW.getTime() - 1_000) : new Date(NOW.getTime() + 86_400_000),
      createdBy: 'dashboard-fixture',
    },
  });
  await prisma.licenseEntitlement.create({
    data: {
      licenseId: license.id,
      code: options.entitlementCode ?? 'REMOTE_CONTROL',
      enabled: options.enabled ?? true,
    },
  });
}

beforeAll(async () => {
  const cA = await prisma.customer.create({ data: { name: 'DASH A' } });
  const cB = await prisma.customer.create({ data: { name: 'DASH B' } });
  const cC = await prisma.customer.create({ data: { name: 'DASH C' } });
  customerAId = cA.id;
  customerBId = cB.id;
  customerCId = cC.id;

  // ---------- Customer A：固定 10 设备 Fixture ----------
  for (let i = 1; i <= 10; i += 1) {
    const id = `dash-a-${String(i).padStart(2, '0')}`;
    deviceIdsA.push(id);
    const lifecycle = i === 9 ? 'Suspended' : i === 10 ? 'Retired' : 'Active';
    await plantDevice(id, customerAId, lifecycle, `FW-ledger-${i}`);
  }
  // A1..A4 在线（5 分钟前心跳）；A5 离线（20 分钟前）；A6..A10 无状态行
  for (let i = 1; i <= 4; i += 1) {
    await plantState(deviceIdsA[i - 1]!, customerAId, {
      licenseStatus: i === 2 ? 'Expired' : i === 4 ? 'Renewed' : 'Active',
      operationalStatus: i === 2 ? 'Maintenance' : 'Active',
    });
  }
  await plantState(deviceIdsA[4]!, customerAId, {
    lastHeartbeatAt: new Date(NOW.getTime() - 20 * 60_000),
    licenseStatus: 'ExpiringSoon',
  });
  await plantRemoteControlLicense(deviceIdsA[0]!, customerAId, 'Active');
  await plantRemoteControlLicense(deviceIdsA[1]!, customerAId, 'Active');
  await plantRemoteControlLicense(deviceIdsA[2]!, customerAId, 'Active', { expired: true });
  await plantRemoteControlLicense(deviceIdsA[3]!, customerAId, 'Revoked');
  await plantRemoteControlLicense(deviceIdsA[4]!, customerAId, 'Active', { enabled: false });
  const a1License = await prisma.license.findFirstOrThrow({ where: { deviceId: deviceIdsA[0]! } });
  await prisma.licenseEntitlement.create({
    data: { licenseId: a1License.id, code: 'OTA_UPDATE', enabled: true },
  });

  // Contract：EFFECTIVE + EXPIRING_SOON 有效；DRAFT/EXPIRED/TERMINATED 不计
  await plantContract(
    customerAId,
    'A-EFFECTIVE',
    'EFFECTIVE',
    new Date('2026-01-01T00:00:00Z'),
    new Date('2027-01-01T00:00:00Z'),
  );
  await plantContract(
    customerAId,
    'A-EXPIRING',
    'EXPIRING_SOON',
    new Date('2026-01-01T00:00:00Z'),
    new Date('2026-09-20T00:00:00Z'),
  );
  await plantContract(
    customerAId,
    'A-DRAFT',
    'DRAFT',
    new Date('2026-01-01T00:00:00Z'),
    new Date('2027-01-01T00:00:00Z'),
  );
  await plantContract(
    customerAId,
    'A-EXPIRED',
    'EXPIRED',
    new Date('2025-01-01T00:00:00Z'),
    new Date('2026-01-01T00:00:00Z'),
  );
  await plantContract(
    customerAId,
    'A-TERMINATED',
    'TERMINATED',
    new Date('2026-01-01T00:00:00Z'),
    new Date('2027-01-01T00:00:00Z'),
  );

  // ESG 今日（上海时间）：A1 + A2；昨日与他 Customer 不计
  await plantEsg(deviceIdsA[0]!, customerAId, TODAY_UTC, 1.5, 10, 100);
  await plantEsg(deviceIdsA[1]!, customerAId, TODAY_UTC, 2.5, 5, 50);
  await plantEsg(deviceIdsA[0]!, customerAId, YESTERDAY_UTC, 99, 99, 99);

  // 告警：7 条 ACTIVE（含同刻决胜）+ 1 条 ACKNOWLEDGED（排除）
  for (let i = 1; i <= 5; i += 1) {
    await plantAlarm(customerAId, deviceIdsA[0]!, `ALM-${i}`, new Date(NOW.getTime() - i * 60_000));
  }
  await plantAlarm(customerAId, deviceIdsA[1]!, 'ALM-TIE-A', new Date(NOW.getTime() - 6 * 60_000));
  await plantAlarm(customerAId, deviceIdsA[1]!, 'ALM-TIE-B', new Date(NOW.getTime() - 6 * 60_000));
  await plantAlarm(customerAId, deviceIdsA[0]!, 'ALM-ACK', NOW, 'ACKNOWLEDGED');

  // 耗材：A1 两种投影（一种未知 + stale）
  await prisma.device.update({ where: { id: deviceIdsA[1]! }, data: { customerId: customerBId } });
  await prisma.consumableRequest.create({
    data: {
      deviceId: deviceIdsA[1]!,
      customerId: customerBId,
      consumableType: 'CARBON_FILTER',
      requestedBy: 'fixture',
      status: 'PENDING',
    },
  });
  await prisma.device.update({ where: { id: deviceIdsA[1]! }, data: { customerId: customerAId } });
  // The old tenant's open ticket and this tenant's closed one must not be in the summary.
  await prisma.consumableRequest.createMany({
    data: [
      {
        deviceId: deviceIdsA[0]!,
        customerId: customerAId,
        consumableType: 'BIO_ADDITIVE',
        requestedBy: 'fixture',
        status: 'PROCESSING',
      },
      {
        deviceId: deviceIdsA[0]!,
        customerId: customerAId,
        consumableType: 'CARBON_FILTER',
        requestedBy: 'fixture',
        status: 'COMPLETED',
      },
    ],
  });
  await prisma.consumableProjection.create({
    data: { deviceId: deviceIdsA[0]!, customerId: customerAId, consumableType: 'CARBON_FILTER', remainingPercent: 80 },
  });
  await prisma.consumableProjection.create({
    data: {
      deviceId: deviceIdsA[0]!,
      customerId: customerAId,
      consumableType: 'BIO_ADDITIVE',
      remainingPercent: null,
      stale: true,
    },
  });

  // ---------- Customer B：隔离对照 ----------
  await plantDevice('dash-b-01', customerBId);
  await plantState('dash-b-01', customerBId, { licenseStatus: 'Revoked' });
  await plantContract(
    customerBId,
    'B-EFFECTIVE',
    'EFFECTIVE',
    new Date('2026-01-01T00:00:00Z'),
    new Date('2027-01-01T00:00:00Z'),
  );
  await plantEsg('dash-b-01', customerBId, TODAY_UTC, 7, 70, 700);
  await plantAlarm(customerBId, 'dash-b-01', 'ALM-B', NOW);
});

describe('BE-DASH-01 总览聚合（固定 10 设备 Fixture）', () => {
  test('单一告警数据源失败时返回区块错误，指标与设备卡片仍独立可用', async () => {
    const fakeClient = {
      device: { findMany: async () => [] },
      deviceLatestState: { findMany: async () => [] },
      contract: { count: async () => 0 },
      esgDailySummary: { aggregate: async () => ({ _sum: {} }) },
      alarm: { findMany: async () => Promise.reject(new Error('alarm unavailable')) },
      consumableProjection: { findMany: async () => [] },
      license: { findMany: async () => [] },
    } as unknown as PrismaClient;
    const h = createAdminDashboardHandlers({ client: fakeClient, now: () => NOW });
    const response = await h.getOverview({ ...req(superAdmin), requestId: 'req-partial' });
    const view = (response.body as DataBody).data;
    assert.equal(response.status, 200);
    assert.equal(view.sections.summary.status, 'READY');
    assert.deepEqual(view.sections.latestAlarms, {
      status: 'ERROR',
      errorCode: 'DASHBOARD_SECTION_UNAVAILABLE',
      requestId: 'req-partial',
      dataUpdatedAt: null,
    });
    assert.equal(view.sections.deviceCards.status, 'READY');
  });

  test('首页在上海零点切至新的统计日', async () => {
    const h = createAdminDashboardHandlers({ ...deps(), now: () => new Date('2026-09-04T16:00:00Z') });
    const view = ((await h.getOverview(req(customerAdmin(customerAId)))).body as DataBody).data;
    assert.equal(view.esgToday.summaryDate, '2026-09-05');
    assert.equal(Number(view.esgToday.feedingWeightKg), 150);
  });

  test('Customer A 指标可复算：Contract/在线率/授权分布/今日 ESG', async () => {
    const h = createAdminDashboardHandlers(deps());
    const res = await h.getOverview(req(customerAdmin(customerAId)));
    assert.equal(res.status, 200);
    const view = (res.body as DataBody).data;

    assert.equal(view.generatedAt, NOW.toISOString());
    assert.equal(view.sections.summary.status, 'READY');
    // 有效 Contract = EFFECTIVE + EXPIRING_SOON = 2
    assert.equal(view.contracts.effectiveTotal, 2);
    // 设备：10 台；在线 4（A1..A4）；在线率 40.0
    assert.equal(view.devices.total, 10);
    assert.equal(view.devices.online, 4);
    assert.equal(view.devices.onlineRatePct, 40);
    // 授权分布：Active 2（A1,A3）+ Expired 1（A2）+ Renewed 1（A4）+ ExpiringSoon 1（A5）+ NONE 5（A6..A10）
    assert.deepEqual(view.devices.licenseDistribution, {
      Active: 2,
      Expired: 1,
      Renewed: 1,
      ExpiringSoon: 1,
      NONE: 5,
    });
    // 今日 ESG：carbon 4.0 / power 15 / feeding 150（昨日 99 不计）
    assert.equal(view.esgToday.summaryDate, '2026-09-05');
    assert.equal(Number(view.esgToday.carbonReductionKg), 4);
    assert.equal(Number(view.esgToday.powerConsumptionKwh), 15);
    assert.equal(Number(view.esgToday.feedingWeightKg), 150);
  });

  test('最新告警：ACTIVE 限定、detectedTime 倒序 + id 决胜、固定 5 条（排序稳定）', async () => {
    const h = createAdminDashboardHandlers(deps());
    const res = await h.getOverview(req(customerAdmin(customerAId)));
    const alarms = (res.body as DataBody).data.latestAlarms;
    assert.equal(alarms.length, 5);
    // 全部 ACTIVE 且属 Customer A（ACKNOWLEDGED 与 B 的告警排除）
    assert.ok(alarms.every((a: Record<string, any>) => a.status === 'ACTIVE' && a.customerId === customerAId));
    // detectedTime 严格非升序
    const times = alarms.map((a: Record<string, any>) => a.detectedTime as string);
    assert.deepEqual(times, [...times].sort().reverse());
    // 最新的 5 条应为 ALM-1..ALM-5（-1..-5 分钟；同刻 TIE 对 -6 分钟均被挤出前 5）
    assert.deepEqual(
      alarms.map((a: Record<string, any>) => a.code),
      ['ALM-1', 'ALM-2', 'ALM-3', 'ALM-4', 'ALM-5'],
    );
    // 两次查询结果一致（排序稳定）
    const again = (await h.getOverview(req(customerAdmin(customerAId)))).body as DataBody;
    assert.deepEqual(
      again.data.latestAlarms.map((a: Record<string, any>) => a.alarmId),
      alarms.map((a: Record<string, any>) => a.alarmId),
    );
  });

  test('Customer 汇总不串线：B 只见自身；平台角色为全平台口径', async () => {
    const h = createAdminDashboardHandlers(deps());
    const resB = await h.getOverview(req(customerAdmin(customerBId)));
    const viewB = (resB.body as DataBody).data;
    assert.equal(viewB.contracts.effectiveTotal, 1);
    assert.equal(viewB.devices.total, 1);
    assert.equal(viewB.devices.online, 1);
    assert.deepEqual(viewB.devices.licenseDistribution, { Revoked: 1 });
    assert.equal(Number(viewB.esgToday.carbonReductionKg), 7);
    assert.equal(viewB.latestAlarms.length, 1);
    assert.equal(viewB.latestAlarms[0].code, 'ALM-B');
    assert.deepEqual(
      viewB.deviceCards.map((card: { deviceId: string }) => card.deviceId),
      ['dash-b-01'],
    );

    // 平台角色：全平台（A 10 台 + B 1 台；Contract 2+1）
    const resP = await h.getOverview(req(superAdmin));
    const viewP = (resP.body as DataBody).data;
    assert.equal(viewP.devices.total, 11);
    assert.deepEqual(
      viewP.deviceCards.map((card: { deviceId: string }) => card.deviceId),
      [...deviceIdsA].sort(),
    );
    assert.equal(viewP.contracts.effectiveTotal, 3);
    assert.equal(Number(viewP.esgToday.carbonReductionKg), 11);
  });

  test('无数据返回 0 而非错误：空 Customer C', async () => {
    const h = createAdminDashboardHandlers(deps());
    const res = await h.getOverview(req(customerAdmin(customerCId)));
    assert.equal(res.status, 200);
    const view = (res.body as DataBody).data;
    assert.equal(view.contracts.effectiveTotal, 0);
    assert.deepEqual(view.devices, { total: 0, online: 0, onlineRatePct: 0, licenseDistribution: {} });
    assert.equal(Number(view.esgToday.carbonReductionKg), 0);
    assert.equal(Number(view.esgToday.powerConsumptionKwh), 0);
    assert.equal(Number(view.esgToday.feedingWeightKg), 0);
    assert.deepEqual(view.latestAlarms, []);
    assert.deepEqual(view.deviceCards, []);
    assert.deepEqual(view.deviceCardPage, { pageNumber: 1, pageSize: 10, totalPages: 1, totalDevices: 0 });
  });

  test('设备卡片：10 台、四轴分离、固件回退、连接质量与耗材', async () => {
    const h = createAdminDashboardHandlers(deps());
    const res = await h.getOverview(req(customerAdmin(customerAId)));
    const cards = (res.body as DataBody).data.deviceCards;
    assert.equal(cards.length, 10);
    assert.deepEqual(
      cards.map((c: Record<string, any>) => c.deviceId),
      [...deviceIdsA].sort(),
    );

    const a1 = cards[0];
    assert.deepEqual(a1.consumableDemand, [{ consumableType: 'BIO_ADDITIVE', status: 'PROCESSING' }]);
    assert.deepEqual(cards[1].consumableDemand, []);
    // 四轴独立字段（DEC-010 不合并）
    assert.equal(a1.lifecycleStatus, 'Active');
    assert.equal(a1.operationalStatus, 'Active');
    assert.equal(a1.connectivity, 'ONLINE');
    assert.equal(a1.licenseStatus, 'Active');
    assert.ok(!('enabled' in a1), 'DEC-010：不得派生 enabled 单字段');
    // 固件（最近上报优先）与连接质量
    assert.equal(a1.firmwareVersion, 'FW-1.1');
    assert.equal(a1.signalStrength, -70);
    assert.equal(a1.networkType, '4G');
    // 耗材：两种投影；未知剩余量为 null + stale
    assert.deepEqual(
      a1.consumables.find((c: Record<string, any>) => c.consumableType === 'CARBON_FILTER'),
      {
        consumableType: 'CARBON_FILTER',
        remainingPercent: 80,
        stale: false,
      },
    );
    assert.deepEqual(
      a1.consumables.find((c: Record<string, any>) => c.consumableType === 'BIO_ADDITIVE'),
      {
        consumableType: 'BIO_ADDITIVE',
        remainingPercent: null,
        stale: true,
      },
    );

    // A6 无状态行：OFFLINE + 固件回退台账值 + licenseStatus null
    const a6 = cards.find((c: Record<string, any>) => c.deviceId === deviceIdsA[5]);
    assert.equal(a6.connectivity, 'OFFLINE');
    assert.equal(a6.firmwareVersion, 'FW-ledger-6');
    assert.equal(a6.licenseStatus, null);
    assert.equal(a6.operationalStatus, null);
  });

  test('卡片动作与 BE-CMD-01 权限矩阵一致：状态门原因码 + Viewer 全 FORBIDDEN（仅描述不执行）', async () => {
    const h = createAdminDashboardHandlers(deps());
    const res = await h.getOverview(req(customerAdmin(customerAId)));
    const cards = (res.body as DataBody).data.deviceCards;
    const actionOf = (card: Record<string, any>, command: string) =>
      card.capabilities.commands.find((a: Record<string, any>) => a.command === command);

    // 全目录 22 条动作描述
    assert.equal(cards[0].capabilities.schemaVersion, '1.0');
    assert.equal(cards[0].capabilities.commands.length, COMMAND_CATALOG.length);
    assert.equal(cards[0].capabilities.ota.denyReason, 'FORBIDDEN');
    // Active 设备：START 允许（denyReason null）
    assert.deepEqual(actionOf(cards[0], 'START'), { command: 'START', allowed: true, denyReason: null });
    // 无有效 License：在线设备按授权原因失败关闭；离线设备优先返回 DEVICE_OFFLINE
    for (const index of [2, 3]) {
      assert.deepEqual(actionOf(cards[index], 'START'), {
        command: 'START',
        allowed: false,
        denyReason: 'REMOTE_CONTROL_ENTITLEMENT_REQUIRED',
      });
    }
    for (const index of [4, 5]) {
      assert.deepEqual(actionOf(cards[index], 'START'), {
        command: 'START',
        allowed: false,
        denyReason: 'DEVICE_OFFLINE',
      });
    }
    // Maintenance（A2 operationalStatus=Maintenance）：START 拒绝 DEVICE_MAINTENANCE_RESTRICTED；STOP 放行
    const a2 = cards.find((c: Record<string, any>) => c.deviceId === deviceIdsA[1]);
    assert.deepEqual(actionOf(a2, 'START'), {
      command: 'START',
      allowed: false,
      denyReason: 'DEVICE_MAINTENANCE_RESTRICTED',
    });
    assert.equal(actionOf(a2, 'STOP').allowed, true);
    // Suspended（A9）同时无心跳：离线门优先失败关闭
    const a9 = cards.find((c: Record<string, any>) => c.deviceId === deviceIdsA[8]);
    assert.equal(actionOf(a9, 'START').denyReason, 'DEVICE_OFFLINE');
    // Retired（A10）同时无心跳：全部 DEVICE_OFFLINE
    const a10 = cards.find((c: Record<string, any>) => c.deviceId === deviceIdsA[9]);
    assert.ok(
      a10.capabilities.commands.every(
        (a: Record<string, any>) => a.allowed === false && a.denyReason === 'DEVICE_OFFLINE',
      ),
    );

    // CustomerViewer（无 command:send）：全部 FORBIDDEN；dashboard:read 仍 200
    const resV = await h.getOverview(req(viewer(customerAId)));
    assert.equal(resV.status, 200);
    const viewerCards = (resV.body as DataBody).data.deviceCards;
    assert.ok(
      viewerCards.every((c: Record<string, any>) =>
        c.capabilities.commands.every(
          (a: Record<string, any>) => a.allowed === false && ['FORBIDDEN', 'DEVICE_OFFLINE'].includes(a.denyReason),
        ),
      ),
    );

    // 无 actor → 401
    assert.equal((await h.getOverview(req(undefined))).status, 401);
  });

  test('平台角色 OTA capability 同时受 permission、entitlement、connectivity 与状态约束', async () => {
    const h = createAdminDashboardHandlers(deps());
    const view = ((await h.getOverview(req(superAdmin))).body as DataBody).data;
    const cards = view.deviceCards as Record<string, any>[];
    const a1 = cards.find((card) => card.deviceId === deviceIdsA[0]);
    const offline = cards.find((card) => card.deviceId === deviceIdsA[4]);
    assert.ok(a1);
    assert.ok(offline);
    assert.deepEqual(a1.capabilities.ota, { allowed: true, denyReason: null });
    assert.equal(offline.capabilities.ota.allowed, false);
    assert.equal(offline.capabilities.ota.denyReason, 'DEVICE_OFFLINE');
  });

  test('设备预览按硬件 ID 跨页排序，尾页及越界页保持租户范围', async () => {
    const customer = await prisma.customer.create({ data: { name: 'Dashboard Preview Pagination' } });
    const expected = Array.from({ length: 13 }, (_, index) => ({
      deviceId: `page-device-${String(13 - index).padStart(2, '0')}`,
      serialNumber: `HW-DEVICE-${String(index + 1).padStart(2, '0')}`,
    }));
    await Promise.all(
      expected.map(({ deviceId, serialNumber }) =>
        plantDevice(deviceId, customer.id, 'Active', 'FW-1.0', serialNumber),
      ),
    );
    const h = createAdminDashboardHandlers(deps());
    const actor = customerAdmin(customer.id);
    const first = await h.getOverview(req(actor));
    const second = await h.getOverview({ ...req(actor), query: { devicePage: '2' } });
    const outOfRange = await h.getOverview({ ...req(actor), query: { devicePage: '5' } });
    const selectIdentity = ({ deviceId, serialNumber }: (typeof expected)[number]) => ({ deviceId, serialNumber });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(outOfRange.status, 200);
    const firstView = (first.body as DataBody).data;
    const secondView = (second.body as DataBody).data;
    assert.deepEqual(firstView.deviceCardPage, { pageNumber: 1, pageSize: 10, totalPages: 2, totalDevices: 13 });
    assert.deepEqual(secondView.deviceCardPage, { ...firstView.deviceCardPage, pageNumber: 2 });
    assert.deepEqual(firstView.deviceCards.map(selectIdentity), expected.slice(0, 10));
    assert.deepEqual(secondView.deviceCards.map(selectIdentity), expected.slice(10));
    assert.deepEqual((outOfRange.body as DataBody).data.deviceCards, secondView.deviceCards);
    assert.equal((outOfRange.body as DataBody).data.deviceCardPage.pageNumber, 2);
    assert.deepEqual(secondView.devices, firstView.devices);
    assert.deepEqual(secondView.latestAlarms, firstView.latestAlarms);
    for (const invalid of ['', '0', '-1', '1.5', '9007199254740992']) {
      const response = await h.getOverview({ ...req(actor), query: { devicePage: invalid } });
      assert.equal(response.status, 400);
      assert.equal((response.body as { error: { code: string } }).error.code, 'VALIDATION_FAILED');
    }
  });
});

test('设备卡片、台账和控制台按同一设备验证固件来源与云端授权', async () => {
  const owner = await prisma.customer.create({ data: { name: 'Cross-page device owner' } });
  const cases = [
    {
      suffix: 'live',
      ledger: 'inventory-1',
      report: 'firmware-live',
      minutesAgo: 5,
      firmware: { version: 'firmware-live', source: 'HEARTBEAT' },
    },
    {
      suffix: 'history',
      ledger: 'inventory-2',
      report: 'firmware-history',
      minutesAgo: 20,
      firmware: { version: 'firmware-history', source: 'HEARTBEAT' },
    },
    {
      suffix: 'ledger',
      ledger: 'inventory-3',
      report: null,
      minutesAgo: 20,
      firmware: { version: 'inventory-3', source: 'INVENTORY' },
    },
    { suffix: 'missing', ledger: null, report: null, minutesAgo: 20, firmware: null },
    {
      suffix: 'transferred',
      ledger: 'inventory-4',
      report: 'old-customer-report',
      minutesAgo: 20,
      firmware: { version: 'inventory-4', source: 'INVENTORY' },
    },
  ];
  for (const item of cases) {
    const id = 'readout-' + item.suffix;
    const initialOwnerId = item.suffix === 'transferred' ? customerBId : owner.id;
    const lifecycle = item.suffix === 'transferred' ? 'Assigned' : 'Active';
    await plantDevice(id, initialOwnerId, lifecycle, item.ledger);
    if (item.suffix !== 'missing') {
      await plantState(id, initialOwnerId, {
        firmwareVersion: item.report,
        licenseStatus: 'Expired',
        lastHeartbeatAt: new Date(NOW.getTime() - item.minutesAgo * 60_000),
      });
    }
    if (initialOwnerId !== owner.id) {
      await plantRemoteControlLicense(id, initialOwnerId, 'Revoked');
      await prisma.device.update({ where: { id }, data: { customerId: owner.id } });
    }
  }
  await plantRemoteControlLicense('readout-live', owner.id, 'Active');
  await plantRemoteControlLicense('readout-history', owner.id, 'Active');
  await plantRemoteControlLicense('readout-history', owner.id, 'Revoked');
  await prisma.deviceLatestState.update({ where: { deviceId: 'readout-history' }, data: { licenseStatus: null } });

  const device = createAdminDeviceHandlers(deps());
  const console = createAdminDeviceConsoleHandlers({
    ...deps(),
    storage: { put: async () => undefined },
    urlSigner: { sign: () => 'https://signed.example.test' },
  });
  const dashboard = createAdminDashboardHandlers(deps());
  const actor = viewer(owner.id);
  const list = await device.list(req(actor));
  const overview = await dashboard.getOverview(req(actor));
  assert.equal(list.status, 200);
  assert.equal(overview.status, 200);
  assertOpenApiResponse('listDevices', 200, list.body);
  assertOpenApiResponse('getDashboardOverview', 200, overview.body);
  const rows = (list.body as DataBody).data;
  const cards = (overview.body as DataBody).data.deviceCards;
  assert.lengthOf(rows, cases.length);
  assert.lengthOf(cards, cases.length);
  for (const item of cases) {
    const id = 'readout-' + item.suffix;
    const request = { ...req(actor), params: { deviceId: id } };
    const detail = await device.detail(request);
    const telemetry = await console.getDeviceConsole(request);
    assert.equal(detail.status, 200);
    assert.equal(telemetry.status, 200);
    assertOpenApiResponse('getDeviceConsole', 200, telemetry.body);
    const row = (detail.body as DataBody).data;
    const card = cards.find((entry: { deviceId: string }) => entry.deviceId === id);
    assert.deepEqual(rows.find((entry: { id: string }) => entry.id === id).firmware, item.firmware);
    assert.deepEqual(row.firmware, item.firmware);
    assert.deepEqual(card.firmware, item.firmware);
    assert.deepEqual((telemetry.body as DataBody).data.device.firmware, item.firmware);
    assert.equal(row.firmwareVersion, item.ledger);
    const expectedCloud = ['live', 'history'].includes(item.suffix) ? 'Active' : null;
    assert.equal(row.license?.status ?? null, expectedCloud);
    assert.equal(card.cloudLicenseStatus, expectedCloud);
    assert.equal(card.connectivity, item.minutesAgo === 5 ? 'ONLINE' : 'OFFLINE');
  }
  assert.equal(cards.find((card: { deviceId: string }) => card.deviceId === 'readout-live').licenseStatus, 'Expired');
  assert.equal(cards.find((card: { deviceId: string }) => card.deviceId === 'readout-history').licenseStatus, null);
  const transferred = await device.detail({ ...req(superAdmin), params: { deviceId: 'readout-transferred' } });
  assert.equal((transferred.body as DataBody).data.license, null);
  const foreign = { ...req(viewer(customerBId)), params: { deviceId: 'readout-history' } };
  assert.equal((await device.detail(foreign)).status, 403);
  assert.equal((await console.getDeviceConsole(foreign)).status, 404);
  const foreignCards = ((await dashboard.getOverview(foreign)).body as DataBody).data.deviceCards;
  assert.notInclude(
    foreignCards.map((card: { deviceId: string }) => card.deviceId),
    'readout-history',
  );
});

test('CP-07 总览允许当前客户续期后的远控，旧客户的有效授权不能沿用', async () => {
  const owner = await prisma.customer.create({ data: { name: 'CP07 dashboard' } });
  for (const [id, customerId] of [
    ['cp07-own', owner.id],
    ['cp07-old', customerBId],
  ] as const) {
    await plantDevice(id, customerId);
    await plantRemoteControlLicense(id, customerId, 'Renewed');
    if (customerId !== owner.id) await prisma.device.update({ where: { id }, data: { customerId: owner.id } });
    await plantState(id, owner.id);
  }
  const response = await createAdminDashboardHandlers(deps()).getOverview(req(customerAdmin(owner.id)));
  assertOpenApiResponse('getDashboardOverview', 200, response.body);
  const cards = (response.body as DataBody).data.deviceCards;
  const action = (id: string) =>
    cards
      .find((card: { deviceId: string }) => card.deviceId === id)
      .capabilities.commands.find((item: { command: string }) => item.command === 'AGITATOR_FORWARD');
  assert.include(action('cp07-own'), { allowed: true, denyReason: null });
  assert.include(action('cp07-old'), { allowed: false, denyReason: 'REMOTE_CONTROL_ENTITLEMENT_REQUIRED' });
});
