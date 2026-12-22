/**
 * BE-SYNC-01 Unified Device Sync 聚合 Service（框架无关）。
 *
 * 定位：POST /api/v1/device/sync 是设备从 CMP 获取完整单一事实源快照的强制接口
 *（实施方案 8.5）。设备经 AUTH-03 verifyDeviceCertificate 认证（mTLS 白名单；
 * Retired 仅在退役确认窗口内放行）。快照服务仅持久化 Device User 版本进入
 * 快照以及后续 lastSyncTime 确认的最小状态，供管理端区分通知发布、快照交付与本地应用。
 *
 * 快照域（完整事实快照，不做增量下发）：
 * - Assignment：当前 ACTIVE 分配（customerId/customerName、siteId/siteName、Region/Subregion、
 *   授权窗口 [assignedAt, endedAt)）；未分配 → null；
 * - Device Metadata：别名/序列号/型号/固件；
 * - License：有效优先（EFFECTIVE_LICENSE_STATUSES 且在有效期内），否则最新一条；未许可 → null；
 *   含 Entitlements（enabled）与签名（Draft 无签名为 null）；
 * - Device Users：本 Customer ACTIVE 用户中 ACTIVE 分配到本设备者；含 DEC-004 验证材料
 *   （version+kdf+salt+hash，Sync 域是唯一授权下发通道，查询 API 不返回）；
 * - Configuration：resolveEffectiveConfiguration（设备定向优先，未来生效不下发）；无 → null；
 * - CP-11：customerTypeVersion=1 时仅读取当前有效分配的购买/租赁标记，无值明确返回 null；
 * - Service Hotline：仅声明 serviceHotlineVersion=1 时返回生效号码或 null，并纳入 ETag；
 * - Operational Status：lifecycleStatus + operationalStatus + connectivity 派生 +
 *   syncIntervalSeconds（Active=300/Suspended=900 为设备契约；Maintenance 经 DEC-001
 *   行为矩阵注入，禁止复制冻结值）。
 *
 * 版本/ETag：etag = 稳定域（assignment/device/license/deviceUsers/configuration/生命周期与
 * 同步节奏）规范 JSON 的 SHA-256；volatile 域（snapshotAt/connectivity/lastHeartbeatAt）不参与，
 * 避免心跳噪声导致 etag 漂移。即使 etag 未变化也返回完整快照（不得省略设备无法安全缓存的
 * 必要域）；lastSyncTime 仅接收并回显，不做增量裁剪。
 *
 * 租户隔离：Assignment/Device Users 以证书绑定设备的 customerId 严格限定（Customer 数据
 * 不串线）；License 按有效分配的设备及客户限定，Configuration 按 deviceId 限定。
 */
import { createHash } from 'node:crypto';
import { withTransaction, type DbClient } from '@fdp/database';
import type { DeviceAuthContext } from '@fdp/auth';
import { normalizeOperationalStatus } from '@fdp/domain';
import type { CustomerType } from '../admin/device-assignment/service.js';
import { EFFECTIVE_LICENSE_STATUSES } from '../admin/customer/repository.js';
import { DEFAULT_CONNECTIVITY_THRESHOLD_MS, deriveConnectivity } from '../admin/device/repository.js';
import { readHotline } from '../admin/settings/hotline.js';
import { readConfigurationContext, resolveEffectiveConfiguration } from '../admin/configuration/service.js';
import type { EffectiveConfiguration } from '../admin/configuration/service.js';
import { listDeviceUsersForSync } from '../admin/device-user/service.js';
import {
  CONFIGURATION_DELIVERY_SCHEMA_VERSION,
  makeConfigurationDelivery,
  recordConfigurationSync,
} from './configuration-delivery.js';
import { DeviceSyncError } from './sync-error.js';
import { isVerifiedClientVersion } from './verified-client-targets.js';
import type {
  ConfigurationDeliveryView,
  ConfigurationProtocol,
  ConfigurationReceipt,
} from './configuration-delivery.js';

export { DEVICE_SYNC_ERROR_HTTP_STATUS, DeviceSyncError, type DeviceSyncErrorCode } from './sync-error.js';

interface DeviceUserSyncReceiptDelegate {
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  createMany(args: { data: readonly Record<string, unknown>[]; skipDuplicates: boolean }): Promise<{ count: number }>;
}

function syncReceipts(client: DbClient): DeviceUserSyncReceiptDelegate {
  return (client as unknown as Record<string, unknown>).deviceUserSyncReceipt as DeviceUserSyncReceiptDelegate;
}

/** 设备契约同步节奏（通信设计 8.5）：Active 每 5 分钟。 */
export const SYNC_INTERVAL_ACTIVE_SECONDS = 300 as const;
/** 设备契约同步节奏（通信设计 8.5）：Suspended 每 15 分钟。 */
export const SYNC_INTERVAL_SUSPENDED_SECONDS = 900 as const;

export interface DeviceSyncDeps {
  readonly client: DbClient;
  readonly configurationDeliveryTargets?: ReadonlyMap<string, string>;
  readonly now?: () => Date;
  /**
   * DEC-001：Maintenance 状态同步节奏（秒）。消费方禁止直接读矩阵 JSON 或复制冻结值，
   * 组合根必须经 contracts/lifecycle/maintenance-behavior.ts 的
   * getMaintenanceSyncIntervalSeconds() 注入。
   */
  readonly maintenanceSyncIntervalSeconds: number;
}

// ---------- 请求解析 ----------

const UTC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/**
 * 解析 Sync 请求体（lastSyncTime 与结构兼容的旧 licenseConfirmation）。
 * body 缺省 → lastSyncTime=null（首次同步）；lastSyncTime 为 null 或 UTC ISO 8601（Z 结尾）。
 */
export interface LicenseConfirmation {
  readonly licenseId: string;
  readonly version: number;
  readonly snapshotEtag: string;
  readonly status: 'RECEIVED' | 'VERIFIED';
}
export interface SyncRequestInput {
  readonly lastSyncTime: string | null;
  /** @deprecated 结构兼容字段；设备激活由云端 License 流程完成。 */
  readonly licenseConfirmation?: LicenseConfirmation;
  readonly serviceHotlineVersion?: 1;
  readonly customerTypeVersion?: 1;
  readonly configurationProtocol?: ConfigurationProtocol;
  readonly configurationReceipt?: ConfigurationReceipt;
}
function parseConfigurationProtocol(value: unknown): ConfigurationProtocol | undefined {
  if (value === undefined) return undefined;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const protocol = value as Record<string, unknown>;
    if (
      Object.keys(protocol).every((key) => key === 'schemaVersion' || key === 'clientVersion') &&
      typeof protocol.schemaVersion === 'number' &&
      Number.isSafeInteger(protocol.schemaVersion) &&
      protocol.schemaVersion >= 1 &&
      isVerifiedClientVersion(protocol.clientVersion)
    ) {
      return { schemaVersion: protocol.schemaVersion, clientVersion: protocol.clientVersion };
    }
  }
  throw new DeviceSyncError('VALIDATION_FAILED', 'configurationProtocol fields are invalid');
}

function parseConfigurationReceipt(
  value: unknown,
  protocol: ConfigurationProtocol | undefined,
): ConfigurationReceipt | undefined {
  if (value === undefined) return undefined;
  if (
    protocol?.schemaVersion === CONFIGURATION_DELIVERY_SCHEMA_VERSION &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value)
  ) {
    const receipt = value as Record<string, unknown>;
    if (
      Object.keys(receipt).every((key) => ['deliveryId', 'configurationId', 'version', 'status'].includes(key)) &&
      typeof receipt.deliveryId === 'string' &&
      /^[0-9a-f]{64}$/.test(receipt.deliveryId) &&
      typeof receipt.configurationId === 'string' &&
      receipt.configurationId.trim() === receipt.configurationId &&
      receipt.configurationId.length > 0 &&
      receipt.configurationId.length <= 128 &&
      typeof receipt.version === 'number' &&
      Number.isSafeInteger(receipt.version) &&
      receipt.version >= 1 &&
      (receipt.status === 'RECEIVED' || receipt.status === 'APPLIED')
    ) {
      return {
        deliveryId: receipt.deliveryId,
        configurationId: receipt.configurationId,
        version: receipt.version,
        status: receipt.status,
      };
    }
  }
  throw new DeviceSyncError('VALIDATION_FAILED', 'configurationReceipt fields or schemaVersion are invalid');
}

export function parseSyncRequest(body: unknown): SyncRequestInput {
  if (body === undefined || body === null) return { lastSyncTime: null };
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new DeviceSyncError('VALIDATION_FAILED', 'The request body must be an object');
  }
  const values = body as Record<string, unknown>;
  const unknown = Object.keys(values).filter(
    (key) =>
      ![
        'lastSyncTime',
        'licenseConfirmation',
        'configurationProtocol',
        'configurationReceipt',
        'serviceHotlineVersion',
        'customerTypeVersion',
      ].includes(key),
  );
  if (unknown.length > 0) {
    throw new DeviceSyncError('VALIDATION_FAILED', `Unknown fields: ${unknown.join(', ')}`);
  }
  const confirmation = values.licenseConfirmation;
  let licenseConfirmation: LicenseConfirmation | undefined;
  if (confirmation !== undefined) {
    if (!confirmation || typeof confirmation !== 'object' || Array.isArray(confirmation))
      throw new DeviceSyncError('VALIDATION_FAILED', 'licenseConfirmation must be an object');
    const c = confirmation as Record<string, unknown>;
    if (
      Object.keys(c).some((k) => !['licenseId', 'version', 'snapshotEtag', 'status'].includes(k)) ||
      typeof c.licenseId !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(c.licenseId) ||
      !Number.isSafeInteger(c.version) ||
      Number(c.version) < 1 ||
      typeof c.snapshotEtag !== 'string' ||
      !/^[a-f0-9]{64}$/.test(c.snapshotEtag) ||
      typeof c.status !== 'string' ||
      !['RECEIVED', 'VERIFIED'].includes(c.status)
    )
      throw new DeviceSyncError('VALIDATION_FAILED', 'licenseConfirmation fields are invalid');
    licenseConfirmation = c as unknown as LicenseConfirmation;
  }
  const configurationProtocol = parseConfigurationProtocol(values.configurationProtocol);
  const configurationReceipt = parseConfigurationReceipt(values.configurationReceipt, configurationProtocol);
  if (values.serviceHotlineVersion !== undefined && values.serviceHotlineVersion !== 1)
    throw new DeviceSyncError('VALIDATION_FAILED', 'serviceHotlineVersion must be 1');
  if (values.customerTypeVersion !== undefined && values.customerTypeVersion !== 1)
    throw new DeviceSyncError('VALIDATION_FAILED', 'customerTypeVersion must be 1');
  const extra = {
    ...(values.customerTypeVersion === 1 ? { customerTypeVersion: 1 as const } : {}),
    ...(values.serviceHotlineVersion === 1 ? { serviceHotlineVersion: 1 as const } : {}),
    ...(licenseConfirmation ? { licenseConfirmation } : {}),
    ...(configurationProtocol ? { configurationProtocol } : {}),
    ...(configurationReceipt ? { configurationReceipt } : {}),
  };
  const value = values.lastSyncTime;
  if (value === undefined || value === null) return { lastSyncTime: null, ...extra };
  if (typeof value !== 'string' || !UTC_TIMESTAMP_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
    throw new DeviceSyncError('VALIDATION_FAILED', 'lastSyncTime must be a UTC ISO 8601 timestamp or null');
  }
  return { lastSyncTime: new Date(value).toISOString(), ...extra };
}

// ---------- 快照视图 ----------

export interface SyncAssignmentView {
  readonly assignmentId: string;
  readonly customerId: string;
  readonly customerName: string;
  readonly siteId: string;
  readonly siteName: string;
  readonly region: string | null;
  readonly subregion: string | null;
  /** 授权窗口起点。 */
  readonly assignedAt: string;
  /** 授权窗口终点（ACTIVE 分配为 null）。 */
  readonly endedAt: string | null;
}

export interface SyncDeviceView {
  readonly deviceId: string;
  readonly alias: string | null;
  readonly serialNumber: string;
  readonly model: string;
  readonly firmwareVersion: string | null;
}

export interface SyncLicenseView {
  readonly licenseId: string;
  readonly status: string;
  readonly validFrom: string;
  readonly validTo: string;
  readonly entitlements: readonly string[];
  /** Issue/Renew 时计算的 HMAC 签名（Draft 为 null）。 */
  readonly signature: string | null;
  readonly version: number;
  /** Exact DEC-020 payload; date-only display fields cannot reconstruct the signed UTC instants. */
  readonly signaturePayload: {
    readonly licenseId: string;
    readonly deviceId: string;
    readonly customerId: string;
    readonly validFrom: string;
    readonly validTo: string;
    readonly entitlements: readonly string[];
  };
  /** 查询时点派生：当前是否有效（可支撑设备运行）。 */
  readonly effective: boolean;
}

const LICENSE_STATUS_WIRE_VALUES: Readonly<Record<string, SyncLicenseView['status']>> = {
  Draft: 'DRAFT',
  Issued: 'ISSUED',
  Active: 'ACTIVE',
  ExpiringSoon: 'EXPIRING_SOON',
  Renewed: 'RENEWED',
  Expired: 'EXPIRED',
  Revoked: 'REVOKED',
};

function licenseStatusToWire(status: string): string {
  const wire = LICENSE_STATUS_WIRE_VALUES[status];
  if (!wire)
    throw new DeviceSyncError('VALIDATION_FAILED', 'The license status is not supported by the device protocol');
  return wire;
}

function entitlementToWire(code: string): string {
  return code === 'OTA_UPDATE' ? 'OTA' : code;
}

export interface SyncDeviceUserView {
  readonly role?: 'admin' | 'operator';
  readonly userId: string;
  readonly username: string;
  readonly displayName: string;
  /** DEC-004@1.0.0 设备本地专用 Argon2id PHC；仅本域下发。 */
  readonly passwordHash: string;
  readonly status: 'ACTIVE';
}

export interface SyncOperationalStatusView {
  readonly lifecycleStatus: string;
  readonly operationalStatus: string | null;
  readonly connectivity: 'ONLINE' | 'OFFLINE';
  readonly lastHeartbeatAt: string | null;
  /** 设备契约同步节奏（秒）；Maintenance 经 DEC-001 行为矩阵注入。 */
  readonly syncIntervalSeconds: number;
}

export interface DeviceSyncSnapshot {
  readonly deviceId: string;
  /** 服务端快照时点。 */
  readonly snapshotAt: string;
  /** 请求回显（首次同步为 null）。 */
  readonly lastSyncTime: string | null;
  /** 稳定域内容寻址版本（SHA-256 hex）；volatile 域不参与。 */
  readonly etag: string;
  readonly assignment: SyncAssignmentView | null;
  readonly device: SyncDeviceView;
  readonly license: SyncLicenseView | null;
  /** Absent only on pre-cutover devices. Only explicit REVOKED removes local access. */
  readonly deviceUsersState?: 'NOT_READY' | 'READY' | 'REVOKED';
  readonly deviceUsers: readonly SyncDeviceUserView[];
  readonly configuration: EffectiveConfiguration['payload'] | null;
  /** CP-10: omitted for legacy clients. An explicit null clears the cached number. */
  readonly serviceHotline?: string | null;
  /** CP-11: only opted-in clients receive a type, or null to clear the previous value. */
  readonly customerType?: CustomerType | null;
  readonly configurationDelivery?: ConfigurationDeliveryView;
  readonly operationalStatus: SyncOperationalStatusView;
}

// ---------- 行类型与数据访问 ----------

interface DeviceRow {
  readonly deviceUserState: string;
  readonly id: string;
  readonly serialNumber: string;
  readonly model: string;
  readonly alias: string | null;
  readonly firmwareVersion: string | null;
  readonly customerId: string | null;
  readonly siteId: string | null;
  readonly lifecycleStatus: string;
}

interface AssignmentRow {
  readonly customerType: CustomerType | null;
  readonly id: string;
  readonly customerId: string;
  readonly siteId: string;
  readonly assignedAt: Date;
  readonly endedAt: Date | null;
}

interface LicenseRow {
  readonly id: string;
  readonly deviceId: string;
  readonly customerId: string;
  readonly status: string;
  readonly validFrom: Date;
  readonly validTo: Date;
  readonly signature: string | null;
  readonly version: number;
  readonly createdAt: Date;
  readonly entitlements: readonly { readonly code: string; readonly enabled: boolean }[];
}

interface LatestStateRow {
  readonly operationalStatus: string | null;
  readonly lastHeartbeatAt: Date | null;
}

interface NameRow {
  readonly id: string;
  readonly name: string;
}

interface SiteRow extends NameRow {
  readonly region: string | null;
  readonly subregion: string | null;
}

function devices(client: DbClient): {
  findFirst(args: { where: Record<string, unknown> }): Promise<DeviceRow | null>;
} {
  return (client as unknown as Record<string, unknown>).device as never;
}

function deviceAssignments(client: DbClient): {
  findFirst(args: { where: Record<string, unknown> }): Promise<AssignmentRow | null>;
} {
  return (client as unknown as Record<string, unknown>).deviceAssignment as never;
}

function licenses(client: DbClient): {
  findMany(args: Record<string, unknown>): Promise<LicenseRow[]>;
} {
  return (client as unknown as Record<string, unknown>).license as never;
}

function latestStates(client: DbClient): {
  findFirst(args: { where: Record<string, unknown> }): Promise<LatestStateRow | null>;
} {
  return (client as unknown as Record<string, unknown>).deviceLatestState as never;
}

function customers(client: DbClient): {
  findFirst(args: { where: Record<string, unknown> }): Promise<NameRow | null>;
} {
  return (client as unknown as Record<string, unknown>).customer as never;
}

function sites(client: DbClient): {
  findFirst(args: { where: Record<string, unknown> }): Promise<SiteRow | null>;
} {
  return (client as unknown as Record<string, unknown>).site as never;
}

// ---------- 域装配 ----------

const OPERATIONAL_FALLBACK_STATUSES = ['Active', 'Maintenance', 'Suspended', 'Retired'] as const;

/** 有效优先（状态在 EFFECTIVE 集合且在有效期内），否则最新一条（createdAt 倒序首行）。 */
function pickSyncLicense(rows: readonly LicenseRow[], now: Date): LicenseRow | null {
  if (rows.length === 0) return null;
  const effective = rows.find(
    (l) =>
      (EFFECTIVE_LICENSE_STATUSES as readonly string[]).includes(l.status) &&
      l.validFrom.getTime() <= now.getTime() &&
      now.getTime() < l.validTo.getTime(),
  );
  return effective ?? rows[0] ?? null;
}

function toLicenseView(row: LicenseRow, now: Date): SyncLicenseView {
  const inWindow = row.validFrom.getTime() <= now.getTime() && now.getTime() < row.validTo.getTime();
  return {
    licenseId: row.id,
    status: licenseStatusToWire(row.status),
    validFrom: row.validFrom.toISOString().slice(0, 10),
    validTo: row.validTo.toISOString().slice(0, 10),
    entitlements: row.entitlements.filter((e) => e.enabled).map((e) => entitlementToWire(e.code)),
    signature: row.signature,
    version: row.version,
    signaturePayload: {
      licenseId: row.id,
      deviceId: row.deviceId,
      customerId: row.customerId,
      validFrom: row.validFrom.toISOString(),
      validTo: row.validTo.toISOString(),
      entitlements: row.entitlements
        .filter((e) => e.enabled)
        .map((e) => entitlementToWire(e.code))
        .sort(),
    },
    effective: (EFFECTIVE_LICENSE_STATUSES as readonly string[]).includes(row.status) && inWindow,
  };
}

/** 设备契约同步节奏：Suspended=900；Maintenance 经 DEC-001 注入；其余沿用 Active=300（暂定）。 */
export function deriveSyncIntervalSeconds(
  deps: Pick<DeviceSyncDeps, 'maintenanceSyncIntervalSeconds'>,
  lifecycleStatus: string,
  operationalStatus: string | null,
): number {
  if (operationalStatus === 'Maintenance') return deps.maintenanceSyncIntervalSeconds;
  if (lifecycleStatus === 'Suspended') return SYNC_INTERVAL_SUSPENDED_SECONDS;
  return SYNC_INTERVAL_ACTIVE_SECONDS;
}

/** 稳定域 ETag（内容寻址）：volatile 域（snapshotAt/connectivity/lastHeartbeatAt）不参与。 */
export function computeSnapshotEtag(
  snapshot: Omit<DeviceSyncSnapshot, 'etag' | 'snapshotAt' | 'lastSyncTime'>,
): string {
  const stable = {
    assignment: snapshot.assignment,
    serviceHotline: snapshot.serviceHotline,
    customerType: snapshot.customerType,
    configuration: snapshot.configuration,
    ...(snapshot.configurationDelivery ? { configurationDelivery: snapshot.configurationDelivery } : {}),
    device: snapshot.device,
    deviceUsersState: snapshot.deviceUsersState,
    deviceUsers: snapshot.deviceUsers,
    license: snapshot.license,
    operationalStatus: {
      lifecycleStatus: snapshot.operationalStatus.lifecycleStatus,
      operationalStatus: snapshot.operationalStatus.operationalStatus,
      syncIntervalSeconds: snapshot.operationalStatus.syncIntervalSeconds,
    },
  };
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

/** 分配、签发、续期和撤销都先锁设备。持有共享锁直至快照及交付记录写完。 */
export async function buildDeviceSyncSnapshot(
  deps: DeviceSyncDeps,
  auth: DeviceAuthContext,
  input: SyncRequestInput,
): Promise<DeviceSyncSnapshot> {
  return withTransaction(deps.client, async (tx) => {
    await tx.$queryRaw`SELECT id FROM devices WHERE id = ${auth.deviceId} FOR SHARE`;
    return assembleSnapshot({ ...deps, client: tx }, auth, input);
  });
}

async function assembleSnapshot(
  deps: DeviceSyncDeps,
  auth: DeviceAuthContext,
  input: SyncRequestInput,
): Promise<DeviceSyncSnapshot> {
  const now = deps.now?.() ?? new Date();
  const device = await devices(deps.client).findFirst({ where: { id: auth.deviceId } });
  // AUTH-03 已校验设备存在；此处防御不存在（证书与设备同事务外被删）
  if (!device) throw new DeviceSyncError('VALIDATION_FAILED', 'The device was not found');

  if (device.customerId !== auth.customerId || device.siteId !== auth.siteId) {
    throw new DeviceSyncError('CONFLICT', 'The device assignment changed during sync; retry');
  }

  const [assignment, latestState] = await Promise.all([
    device.customerId && device.siteId
      ? deviceAssignments(deps.client).findFirst({
          where: {
            deviceId: device.id,
            customerId: device.customerId,
            siteId: device.siteId,
            status: 'ACTIVE',
            assignedAt: { lte: now },
            OR: [{ endedAt: null }, { endedAt: { gt: now } }],
          },
        })
      : null,
    latestStates(deps.client).findFirst({ where: { deviceId: device.id } }),
  ]);

  let assignmentView: SyncAssignmentView | null = null;
  if (assignment && device.customerId && device.siteId) {
    const [customer, site] = await Promise.all([
      customers(deps.client).findFirst({ where: { id: assignment.customerId } }),
      sites(deps.client).findFirst({ where: { id: assignment.siteId, customerId: assignment.customerId } }),
    ]);
    if (customer && site) {
      assignmentView = {
        assignmentId: assignment.id,
        customerId: assignment.customerId,
        customerName: customer.name,
        siteId: assignment.siteId,
        siteName: site.name,
        region: site.region,
        subregion: site.subregion,
        assignedAt: assignment.assignedAt.toISOString(),
        endedAt: assignment.endedAt?.toISOString() ?? null,
      };
    }
  }

  // Preserve the legacy wire shape until a device is explicitly cut over.
  const fixed = device.deviceUserState !== 'LEGACY';
  const deliveredUsers =
    assignmentView && device.lifecycleStatus !== 'Retired'
      ? await listDeviceUsersForSync(deps, assignmentView.customerId, device.id, device.deviceUserState)
      : [];
  const deviceUsersState =
    device.deviceUserState === 'REVOKED' ||
    device.lifecycleStatus === 'Retired' ||
    (device.deviceUserState === 'READY' && !assignmentView)
      ? ('REVOKED' as const)
      : deliveredUsers.length === 2
        ? ('READY' as const)
        : ('NOT_READY' as const);
  const deviceUsers: SyncDeviceUserView[] = deliveredUsers.map(
    ({ userId, username, displayName, passwordHash, status, role }) => ({
      userId,
      username,
      displayName,
      passwordHash,
      status,
      ...(role ? { role } : {}),
    }),
  );

  // 有效优先和历史回退共用同一归属条件，未分配时不查询旧客户授权。
  const licenseRows = assignmentView
    ? await licenses(deps.client).findMany({
        where: { deviceId: device.id, customerId: assignmentView.customerId },
        include: { entitlements: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      })
    : [];
  const license = pickSyncLicense(licenseRows, now);
  const configuration = await resolveEffectiveConfiguration(deps, device.id, now);
  const protocol = input.configurationProtocol;
  const useConfigurationDelivery =
    device.lifecycleStatus !== 'Retired' &&
    protocol?.schemaVersion === CONFIGURATION_DELIVERY_SCHEMA_VERSION &&
    deps.configurationDeliveryTargets?.get(device.id) === protocol.clientVersion;
  const configurationDelivery =
    useConfigurationDelivery && configuration
      ? makeConfigurationDelivery(device.id, configuration, await readConfigurationContext(deps.client, device, now))
      : undefined;
  if (useConfigurationDelivery) {
    const recorded = await recordConfigurationSync(
      deps.client,
      device.id,
      now,
      input.configurationReceipt,
      configurationDelivery && configuration
        ? { deliveryId: configurationDelivery.deliveryId, versionId: configuration.versionId }
        : undefined,
    );
    if (!recorded) throw new DeviceSyncError('CONFLICT', 'The configuration receipt does not match a served snapshot');
  }

  const operationalStatus =
    normalizeOperationalStatus(latestState?.operationalStatus) ??
    (OPERATIONAL_FALLBACK_STATUSES.includes(device.lifecycleStatus as (typeof OPERATIONAL_FALLBACK_STATUSES)[number])
      ? device.lifecycleStatus
      : null);

  const operational: SyncOperationalStatusView = {
    lifecycleStatus: device.lifecycleStatus,
    operationalStatus,
    connectivity: deriveConnectivity(latestState?.lastHeartbeatAt ?? null, now, DEFAULT_CONNECTIVITY_THRESHOLD_MS),
    lastHeartbeatAt: latestState?.lastHeartbeatAt?.toISOString() ?? null,
    syncIntervalSeconds: deriveSyncIntervalSeconds(deps, device.lifecycleStatus, operationalStatus),
  };

  const core = {
    deviceId: device.id,
    assignment: assignmentView,
    ...(input.customerTypeVersion === 1
      ? {
          customerType:
            assignmentView && device.lifecycleStatus !== 'Retired' ? (assignment?.customerType ?? null) : null,
        }
      : {}),
    ...(input.serviceHotlineVersion === 1
      ? {
          serviceHotline:
            device.lifecycleStatus === 'Retired'
              ? null
              : (await readHotline(deps.client, assignmentView?.customerId ?? null)).effectivePhone,
        }
      : {}),
    device: {
      deviceId: device.id,
      alias: device.alias,
      serialNumber: device.serialNumber,
      model: device.model,
      firmwareVersion: device.firmwareVersion,
    },
    license: license ? toLicenseView(license, now) : null,
    deviceUsers,
    ...(fixed ? { deviceUsersState } : {}),
    configuration: configuration?.payload ?? null,
    ...(configurationDelivery ? { configurationDelivery } : {}),
    operationalStatus: operational,
  };

  // lastSyncTime 是设备声明的上次成功同步时点。只确认此前已提供且不晚于该时点的快照；
  // 对未来时间做 now 上限保护，也不由此推断设备已经应用内容。
  if (input.lastSyncTime) {
    const reported = new Date(input.lastSyncTime);
    const acknowledgedThrough = reported.getTime() <= now.getTime() ? reported : now;
    await syncReceipts(deps.client).updateMany({
      where: { deviceId: device.id, servedAt: { lte: acknowledgedThrough }, acknowledgedAt: null },
      data: { acknowledgedAt: now, deviceReportedLastSyncAt: reported },
    });
  }
  if (deliveredUsers.length > 0) {
    await syncReceipts(deps.client).createMany({
      data: deliveredUsers.map((user) => ({
        deviceId: device.id,
        deviceUserId: user.userId,
        entityVersion: user.version,
        servedAt: now,
      })),
      skipDuplicates: true,
    });
  }

  return {
    ...core,
    snapshotAt: now.toISOString(),
    lastSyncTime: input.lastSyncTime,
    etag: computeSnapshotEtag(core),
  };
}
