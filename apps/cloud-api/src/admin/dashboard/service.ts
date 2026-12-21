import { openDemandByDevice, type OpenDemand } from '../../consumable/demand.js';
import { esgSummaryDate } from '@fdp/contracts/domain/esg-policy.js';
/**
 * BE-DASH-01 管理后台总览聚合领域服务（框架无关，只读）。
 *
 * 指标定义（固定，分母/时间窗口如下；与 admin-dashboard-api.json DTO 注释一致）：
 * - 有效 Contract 总数：status ∉ {DRAFT, TERMINATED} 且 startAt <= generatedAt < endAt
 *   （EFFECTIVE + EXPIRING_SOON；分母为 scope 内全部 Contract）；
 * - 设备总数：scope 内 devices 行数（分母）；在线数：lastHeartbeatAt 距 generatedAt
 *   ≤ 10 分钟（DEC-024@1.0.0，复用 BE-DEV-01 deriveConnectivity，不读取 connectivity 存储字段）；
 *   在线率 = online/total×100 保留 1 位小数，total=0 → 0（无数据返回 0 而非错误）；
 * - 授权状态分布：device_latest_state.licenseStatus → 设备数；无状态行计入 NONE 桶；
 * - 今日 ESG：esg_daily_summary 按 summaryDate = generatedAt 的 上海自然日 + scope 内
 *   设备求和（carbonReductionKg/powerConsumptionKwh/feedingWeightKg）；无数据为 0；
 * - 最新业务告警：status = ACTIVE，detectedTime 倒序 + id 决胜，固定 5 条（排序稳定）；
 * - 设备卡片：scope 内按入网序列号升序分页，每页 10 台；四轴分离（DEC-010：lifecycle /
 *   operational / connectivity / license 不合并不派生单字段）；Command/OTA 共用
 *   schemaVersion=1.0 capability，离线、权限、Entitlement 与设备状态均失败关闭，
 *   不在查询中执行命令或发起升级；
 * - 卡片按设备和当前客户批量查询未结申请，读取失败时省略 consumableDemand。
 * - 聚合分为 summary/latestAlarms/deviceCards 三个独立状态区块，单一数据源失败不遮蔽
 *   其他区块，并携 errorCode/requestId/dataUpdatedAt；
 * - Customer scope：Customer actor 强制 actor.customerId（汇总不串线）；平台角色全平台口径；
 * - 功能边界：不返回 AWS CPU、队列深度等运维指标。
 */
import { COMMAND_CATALOG } from '@fdp/domain';
import { hasPermission } from '@fdp/auth';
import type { ActorContext } from '@fdp/auth';
import type { DbClient } from '@fdp/database';
import {
  DEFAULT_CONNECTIVITY_THRESHOLD_MS,
  deriveConnectivity,
  firmwareReadout,
  pickCurrentLicense,
} from '../device/repository.js';
import type { FirmwareReadout } from '../device/repository.js';
import { commandAuthorizationDenyReason, remoteControlLicenseFilter } from '../command/authorization.js';

export interface DashboardDeps {
  readonly client: DbClient;
  readonly now?: () => Date;
}

/** 最新业务告警固定条数。 */
export const DASHBOARD_LATEST_ALARM_LIMIT = 5;
/** 设备预览的每页台数。 */
export const DASHBOARD_DEVICE_CARD_LIMIT = 10;

// ---------- 行类型与数据访问 ----------

interface DeviceRow {
  readonly id: string;
  readonly serialNumber: string;
  readonly alias: string | null;
  readonly model: string;
  readonly lifecycleStatus: string;
  readonly firmwareVersion: string | null;
  readonly customerId: string | null;
}

interface LatestStateRow {
  readonly deviceId: string;
  readonly customerId: string | null;
  readonly lastHeartbeatAt: Date | null;
  readonly operationalStatus: string | null;
  readonly licenseStatus: string | null;
  readonly firmwareVersion: string | null;
  readonly signalStrength: number | null;
  readonly networkType: string | null;
}

interface AlarmRow {
  readonly id: string;
  readonly deviceId: string;
  readonly customerId: string | null;
  readonly code: string;
  readonly severity: string;
  readonly status: string;
  readonly detectedTime: Date;
}

interface ConsumableRow {
  readonly deviceId: string;
  readonly consumableType: string;
  readonly remainingPercent: number | null;
  readonly stale: boolean;
}

interface LicenseRow {
  readonly deviceId: string;
}

interface CloudLicenseRow extends LicenseRow {
  readonly customerId: string;
  readonly status: string;
}

interface TableDelegate {
  findMany(args: Record<string, unknown>): Promise<never[]>;
  count(args: { where: Record<string, unknown> }): Promise<number>;
  aggregate(args: Record<string, unknown>): Promise<Record<string, Record<string, unknown>>>;
}

function table(client: DbClient, name: string): TableDelegate {
  return (client as unknown as Record<string, unknown>)[name] as TableDelegate;
}

// ---------- DTO ----------

export interface DashboardOverview {
  readonly generatedAt: string;
  readonly sections: {
    readonly summary: DashboardSectionStatus;
    readonly latestAlarms: DashboardSectionStatus;
    readonly deviceCards: DashboardSectionStatus;
  };
  readonly contracts: { readonly effectiveTotal: number };
  readonly devices: {
    readonly total: number;
    readonly online: number;
    readonly onlineRatePct: number;
    readonly licenseDistribution: Readonly<Record<string, number>>;
  };
  readonly esgToday: {
    readonly summaryDate: string;
    readonly carbonReductionKg: number;
    readonly powerConsumptionKwh: number;
    readonly feedingWeightKg: number;
  };
  readonly latestAlarms: readonly {
    readonly alarmId: string;
    readonly deviceId: string;
    readonly customerId: string | null;
    readonly code: string;
    readonly severity: string;
    readonly status: string;
    readonly detectedTime: string;
  }[];
  readonly deviceCards: readonly DeviceCardView[];
  readonly deviceCardPage: {
    readonly pageNumber: number;
    readonly pageSize: number;
    readonly totalPages: number;
    readonly totalDevices: number;
  };
}

export interface DashboardSectionStatus {
  readonly status: 'READY' | 'ERROR';
  readonly errorCode: 'DASHBOARD_SECTION_UNAVAILABLE' | null;
  readonly requestId: string;
  readonly dataUpdatedAt: string | null;
}

export interface DeviceCardView {
  readonly deviceId: string;
  readonly serialNumber: string;
  readonly alias: string | null;
  readonly model: string;
  readonly lifecycleStatus: string;
  readonly operationalStatus: string | null;
  readonly connectivity: 'ONLINE' | 'OFFLINE';
  readonly licenseStatus: string | null;
  readonly firmwareVersion: string | null;
  readonly firmware: FirmwareReadout | null;
  readonly cloudLicenseStatus?: string | null;
  readonly signalStrength: number | null;
  readonly networkType: string | null;
  readonly consumableDemand?: readonly OpenDemand[];
  readonly consumables: readonly {
    readonly consumableType: string;
    readonly remainingPercent: number | null;
    readonly stale: boolean;
  }[];
  readonly capabilities: {
    readonly schemaVersion: '1.0';
    readonly commands: readonly {
      readonly command: string;
      readonly allowed: boolean;
      readonly denyReason: string | null;
    }[];
    readonly ota: {
      readonly allowed: boolean;
      readonly denyReason: string | null;
    };
  };
}

// ---------- 聚合 ----------

function toNumber(value: unknown): number {
  if (value === null || value === undefined) return 0;
  return Number(value);
}

export async function getDashboardOverview(
  deps: DashboardDeps,
  actor: ActorContext,
  requestId = 'dashboard-service',
  requestedDevicePage = 1,
): Promise<DashboardOverview> {
  const now = deps.now?.() ?? new Date();
  const client = deps.client;
  // Customer scope：Customer actor 强制自身（汇总不串线）；平台角色全平台口径
  const scopedCustomerId = actor.actorType === 'customer' ? (actor.customerId ?? '__none__') : undefined;

  const [devicesResult, latestStatesResult, contractsResult, esgResult, alarmsResult] = await Promise.allSettled([
    table(client, 'device').findMany({
      where: scopedCustomerId ? { customerId: scopedCustomerId } : {},
      orderBy: { serialNumber: 'asc' },
    }) as unknown as Promise<DeviceRow[]>,
    table(client, 'deviceLatestState').findMany({
      where: scopedCustomerId ? { customerId: scopedCustomerId } : {},
    }) as unknown as Promise<LatestStateRow[]>,
    table(client, 'contract').count({
      where: {
        ...(scopedCustomerId ? { customerId: scopedCustomerId } : {}),
        status: { notIn: ['DRAFT', 'TERMINATED'] },
        startAt: { lte: now },
        endAt: { gt: now },
      },
    }),
    table(client, 'esgDailySummary').aggregate({
      _sum: { carbonReductionKg: true, powerConsumptionKwh: true, feedingWeightKg: true },
      where: { summaryDate: esgSummaryDate(now), ...(scopedCustomerId ? { customerId: scopedCustomerId } : {}) },
    }),
    table(client, 'alarm').findMany({
      where: { status: 'ACTIVE', ...(scopedCustomerId ? { customerId: scopedCustomerId } : {}) },
      orderBy: [{ detectedTime: 'desc' }, { id: 'desc' }],
      take: DASHBOARD_LATEST_ALARM_LIMIT,
    }) as unknown as Promise<AlarmRow[]>,
  ]);
  const devices = devicesResult.status === 'fulfilled' ? devicesResult.value : [];
  const deviceIds = new Set(devices.map((d) => d.id));
  const latestStates =
    latestStatesResult.status === 'fulfilled'
      ? latestStatesResult.value.filter((state) => deviceIds.has(state.deviceId))
      : [];
  const effectiveContracts = contractsResult.status === 'fulfilled' ? contractsResult.value : 0;
  const esgSum = esgResult.status === 'fulfilled' ? esgResult.value : { _sum: {} };
  const alarms = alarmsResult.status === 'fulfilled' ? alarmsResult.value : [];

  const stateByDevice = new Map(latestStates.map((s) => [s.deviceId, s]));

  // 在线/授权分布（四轴分离：connectivity 由 lastHeartbeatAt 派生，license 轴独立计数）
  let online = 0;
  const licenseDistribution: Record<string, number> = {};
  for (const device of devices) {
    const state = stateByDevice.get(device.id);
    if (deriveConnectivity(state?.lastHeartbeatAt ?? null, now, DEFAULT_CONNECTIVITY_THRESHOLD_MS) === 'ONLINE') {
      online += 1;
    }
    const bucket = state?.licenseStatus ?? 'NONE';
    licenseDistribution[bucket] = (licenseDistribution[bucket] ?? 0) + 1;
  }
  const total = devices.length;

  const totalPages = Math.max(1, Math.ceil(total / DASHBOARD_DEVICE_CARD_LIMIT));
  const pageNumber = Math.min(requestedDevicePage, totalPages);
  const firstCardIndex = (pageNumber - 1) * DASHBOARD_DEVICE_CARD_LIMIT;
  const cardDevices = devices.slice(firstCardIndex, firstCardIndex + DASHBOARD_DEVICE_CARD_LIMIT);
  const cardDeviceIds = cardDevices.map((d) => d.id);
  const mayReadDeviceSummary = actor.roles.some((role) => hasPermission(role, 'device:read'));
  const [
    demandResult,
    consumablesResult,
    effectiveRemoteControlLicensesResult,
    effectiveOtaLicensesResult,
    cloudLicensesResult,
  ] = await Promise.allSettled([
    openDemandByDevice(client, cardDevices),
    table(client, 'consumableProjection').findMany({
      where: { deviceId: { in: cardDeviceIds } },
    }) as unknown as Promise<ConsumableRow[]>,
    table(client, 'license').findMany({
      where: {
        deviceId: { in: cardDeviceIds },
        ...remoteControlLicenseFilter(now),
      },
      select: { deviceId: true, customerId: true },
    }) as unknown as Promise<Pick<CloudLicenseRow, 'deviceId' | 'customerId'>[]>,
    table(client, 'license').findMany({
      where: {
        deviceId: { in: cardDeviceIds },
        status: { in: ['Active', 'ExpiringSoon'] },
        validFrom: { lte: now },
        validTo: { gt: now },
        entitlements: { some: { code: 'OTA_UPDATE', enabled: true } },
      },
      select: { deviceId: true },
    }) as unknown as Promise<LicenseRow[]>,
    mayReadDeviceSummary && cardDeviceIds.length > 0
      ? (table(client, 'license').findMany({
          where: { deviceId: { in: cardDeviceIds }, ...(scopedCustomerId ? { customerId: scopedCustomerId } : {}) },
          select: { deviceId: true, customerId: true, status: true },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }) as unknown as Promise<CloudLicenseRow[]>)
      : Promise.resolve([]),
  ]);
  const cloudLicensesByDevice = new Map<string, CloudLicenseRow[]>();
  if (cloudLicensesResult.status === 'fulfilled') {
    for (const license of cloudLicensesResult.value) {
      const rows = cloudLicensesByDevice.get(license.deviceId) ?? [];
      rows.push(license);
      cloudLicensesByDevice.set(license.deviceId, rows);
    }
  }
  const consumables = consumablesResult.status === 'fulfilled' ? consumablesResult.value : [];
  const effectiveRemoteControlLicenses =
    effectiveRemoteControlLicensesResult.status === 'fulfilled' ? effectiveRemoteControlLicensesResult.value : [];
  const effectiveOtaLicenses =
    effectiveOtaLicensesResult.status === 'fulfilled' ? effectiveOtaLicensesResult.value : [];
  const remoteLicenseOwners = new Map(effectiveRemoteControlLicenses.map((row) => [row.deviceId, row.customerId]));
  const otaUpgradableDeviceIds = new Set(effectiveOtaLicenses.map((row) => row.deviceId));
  const consumablesByDevice = new Map<string, ConsumableRow[]>();
  for (const row of consumables) {
    const list = consumablesByDevice.get(row.deviceId) ?? [];
    list.push(row);
    consumablesByDevice.set(row.deviceId, list);
  }

  const cardViews: DeviceCardView[] = cardDevices.map((device) => {
    const state = stateByDevice.get(device.id);
    const connectivity = deriveConnectivity(state?.lastHeartbeatAt ?? null, now, DEFAULT_CONNECTIVITY_THRESHOLD_MS);
    const commands = COMMAND_CATALOG.map((spec) => {
      const authorizationReason = commandAuthorizationDenyReason({
        actor,
        deviceCustomerId: device.customerId,
        lifecycleStatus: device.lifecycleStatus,
        operationalStatus: state?.operationalStatus ?? null,
        command: spec.command,
        hasRemoteControlEntitlement: remoteLicenseOwners.get(device.id) === device.customerId,
      });
      const denyReason = connectivity === 'OFFLINE' ? 'DEVICE_OFFLINE' : authorizationReason;
      return { command: spec.command, allowed: denyReason === null, denyReason };
    });
    const otaDenyReason = !actor.roles.some((role) => hasPermission(role, 'ota:write'))
      ? 'FORBIDDEN'
      : actor.actorType === 'customer' && actor.customerId !== device.customerId
        ? 'FORBIDDEN'
        : connectivity === 'OFFLINE'
          ? 'DEVICE_OFFLINE'
          : device.lifecycleStatus !== 'Active' || state?.operationalStatus === 'Retired'
            ? 'DEVICE_NOT_ACTIVE'
            : !otaUpgradableDeviceIds.has(device.id)
              ? 'OTA_ENTITLEMENT_REQUIRED'
              : null;
    const firmware = firmwareReadout(state, device);
    return {
      deviceId: device.id,
      serialNumber: device.serialNumber,
      alias: device.alias,
      model: device.model,
      lifecycleStatus: device.lifecycleStatus,
      operationalStatus: state?.operationalStatus ?? null,
      connectivity,
      licenseStatus: state?.licenseStatus ?? null,
      firmwareVersion: firmware?.version ?? null,
      firmware,
      ...(mayReadDeviceSummary && cloudLicensesResult.status === 'fulfilled'
        ? {
            cloudLicenseStatus:
              pickCurrentLicense(cloudLicensesByDevice.get(device.id) ?? [], device.customerId)?.status ?? null,
          }
        : {}),
      signalStrength: state?.signalStrength ?? null,
      networkType: state?.networkType ?? null,
      ...(demandResult.status === 'fulfilled' ? { consumableDemand: demandResult.value.get(device.id) ?? [] } : {}),
      consumables: (consumablesByDevice.get(device.id) ?? []).map((c) => ({
        consumableType: c.consumableType,
        remainingPercent: c.remainingPercent,
        stale: c.stale,
      })),
      capabilities: {
        schemaVersion: '1.0',
        commands,
        ota: { allowed: otaDenyReason === null, denyReason: otaDenyReason },
      },
    };
  });

  const summaryDate = esgSummaryDate(now);
  return {
    generatedAt: now.toISOString(),
    sections: {
      summary: sectionStatus(
        devicesResult.status === 'fulfilled' &&
          latestStatesResult.status === 'fulfilled' &&
          contractsResult.status === 'fulfilled' &&
          esgResult.status === 'fulfilled',
        requestId,
        now,
      ),
      latestAlarms: sectionStatus(alarmsResult.status === 'fulfilled', requestId, now),
      deviceCards: sectionStatus(
        devicesResult.status === 'fulfilled' &&
          latestStatesResult.status === 'fulfilled' &&
          demandResult.status === 'fulfilled' &&
          consumablesResult.status === 'fulfilled' &&
          effectiveRemoteControlLicensesResult.status === 'fulfilled' &&
          effectiveOtaLicensesResult.status === 'fulfilled',
        requestId,
        now,
      ),
    },
    contracts: { effectiveTotal: effectiveContracts },
    devices: {
      total,
      online,
      onlineRatePct: total === 0 ? 0 : Math.round((online / total) * 1000) / 10,
      licenseDistribution,
    },
    esgToday: {
      summaryDate: summaryDate.toISOString().slice(0, 10),
      carbonReductionKg: toNumber(esgSum._sum?.carbonReductionKg),
      powerConsumptionKwh: toNumber(esgSum._sum?.powerConsumptionKwh),
      feedingWeightKg: toNumber(esgSum._sum?.feedingWeightKg),
    },
    latestAlarms: (alarms as AlarmRow[]).map((a) => ({
      alarmId: a.id,
      deviceId: a.deviceId,
      customerId: a.customerId,
      code: a.code,
      severity: a.severity,
      status: a.status,
      detectedTime: a.detectedTime.toISOString(),
    })),
    deviceCards: cardViews,
    deviceCardPage: { pageNumber, pageSize: DASHBOARD_DEVICE_CARD_LIMIT, totalPages, totalDevices: total },
  };
}

function sectionStatus(ready: boolean, requestId: string, now: Date): DashboardSectionStatus {
  return {
    status: ready ? 'READY' : 'ERROR',
    errorCode: ready ? null : 'DASHBOARD_SECTION_UNAVAILABLE',
    requestId,
    dataUpdatedAt: ready ? now.toISOString() : null,
  };
}
