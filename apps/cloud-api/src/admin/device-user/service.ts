// CP-08: fixed accounts are provisioned with the device. Legacy accounts are read-only.
// Passwords are derived on the server and verifiers are only exposed via authenticated Device Sync.
import type { DbClient } from '@fdp/database';
import { audited, REDACTED } from '@fdp/database';
import type { ActorContext } from '@fdp/auth';
import {
  deviceUserConflict,
  deviceUserNotFound,
  deviceUserValidationFailed,
  deviceUserVersionConflict,
} from './errors.js';
import { hashDeviceUserPassword, isFixedDeviceVerifier } from './verifier.js';

export const USERS_CHANGED_NOTIFICATION = 'USERS_CHANGED' as const;

const notificationTopic = (deviceId: string): string => `bnx/device/${deviceId}/notification`;

export interface DeviceUserDeps {
  readonly client: DbClient;
  readonly now?: () => Date;
  /** 测试可注入；生产缺省使用 DEC-004 固定参数 Argon2id。 */
  readonly hashPassword?: (password: string) => Promise<string>;
}

/** 管理查询 DTO 永不包含 passwordHash（DEC-004 脱敏）。 */
export type DeviceAccountRole = 'admin' | 'operator';

export interface DeviceUserView {
  readonly role?: DeviceAccountRole;
  readonly passwordConfigured?: boolean;
  readonly deviceUserId: string;
  readonly customerId: string;
  readonly username: string;
  readonly displayName: string | null;
  readonly status: string;
  /** 同步版本（兼 If-Match 乐观锁）。 */
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly assignedDeviceId?: string;
}

interface DeviceUserReadView extends DeviceUserView {
  readonly customerName: string | null;
}

export interface DeviceUserListItemView extends DeviceUserReadView {
  readonly activeDeviceCount: number;
}

export interface DeviceUserAssignmentView {
  readonly assignmentId: string;
  readonly deviceId: string;
  readonly status: string;
  readonly assignedAt: string;
  readonly revokedAt: string | null;
}

export interface DeviceUserDetailView extends DeviceUserReadView {
  readonly assignments: readonly DeviceUserAssignmentView[];
  readonly syncStates: readonly DeviceUserSyncStateView[];
}

export interface DeviceUserSyncStateView {
  readonly deviceId: string;
  readonly entityVersion: number | null;
  readonly notificationStatus: 'PENDING' | 'PUBLISHED' | 'FAILED' | 'NOT_REQUESTED';
  readonly notificationPublishedAt: string | null;
  readonly deliveredEntityVersion: number | null;
  readonly snapshotStatus: 'NOT_SERVED' | 'SERVED' | 'ACKNOWLEDGED';
  readonly snapshotServedAt: string | null;
  readonly deviceReportedLastSyncAt: string | null;
  /** 当前协议没有设备应用确认回执；禁止把消息发布或快照确认误报为已应用。 */
  readonly deviceApplyStatus: 'NOT_REPORTED';
}

interface UserRow {
  readonly fixedDeviceId: string | null;
  readonly bindingVersion: number;
  readonly id: string;
  readonly customerId: string;
  readonly username: string;
  readonly displayName: string | null;
  readonly status: string;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

interface AssignmentRow {
  readonly id: string;
  readonly deviceUserId: string;
  readonly deviceId: string;
  readonly customerId: string;
  readonly status: string;
  readonly assignedAt: Date;
  readonly revokedAt: Date | null;
}

// 管理端只读取账户资料，不读取设备用于本地登录的验证材料。
const ADMIN_USER_SELECT = {
  fixedDeviceId: true,
  bindingVersion: true,
  id: true,
  customerId: true,
  username: true,
  displayName: true,
  status: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;

function accountAuditReason(reason: string | undefined, submittedPassword?: string): string | null {
  if (!reason) return null;
  const password = submittedPassword?.trim();
  if ((password && reason.includes(password)) || reason.includes('$argon2id$')) return REDACTED;
  return reason;
}

interface DeviceUserDelegate {
  findFirst(args: Record<string, unknown>): Promise<UserRow | null>;
  findMany(args: Record<string, unknown>): Promise<(UserRow & { assignments: { deviceId: string }[] })[]>;
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
}

interface AssignmentDelegate {
  findMany(args: Record<string, unknown>): Promise<AssignmentRow[]>;
}

interface OutboxDelegate {
  create(args: { data: Record<string, unknown> }): Promise<unknown>;
  findMany(args: Record<string, unknown>): Promise<
    readonly {
      status: string;
      payload: unknown;
      publishedAt: Date | null;
      createdAt: Date;
    }[]
  >;
}

interface SyncReceiptDelegate {
  findMany(args: Record<string, unknown>): Promise<
    readonly {
      deviceId: string;
      entityVersion: number;
      servedAt: Date;
      deviceReportedLastSyncAt: Date | null;
      acknowledgedAt: Date | null;
    }[]
  >;
}

function users(client: DbClient): DeviceUserDelegate {
  return (client as unknown as Record<string, unknown>).deviceUser as DeviceUserDelegate;
}

function assignments(client: DbClient): AssignmentDelegate {
  return (client as unknown as Record<string, unknown>).deviceUserAssignment as AssignmentDelegate;
}

function toView(row: UserRow): DeviceUserView {
  return {
    ...(row.fixedDeviceId
      ? {
          assignedDeviceId: row.fixedDeviceId,
          role: row.username as DeviceAccountRole,
          // Each fixed-account version after this ownership boundary is a password write.
          passwordConfigured: row.version > row.bindingVersion,
        }
      : {}),
    deviceUserId: row.id,
    customerId: row.customerId,
    username: row.username,
    displayName: row.displayName,
    status: row.status,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toAssignmentView(row: AssignmentRow): DeviceUserAssignmentView {
  return {
    assignmentId: row.id,
    deviceId: row.deviceId,
    status: row.status,
    assignedAt: row.assignedAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}

/** 加载用户并做租户校验（Customer 角色跨 Customer → 404）。 */
async function loadUser(client: DbClient, actor: ActorContext, deviceUserId: string): Promise<UserRow> {
  const row = await users(client).findFirst({ select: ADMIN_USER_SELECT, where: { id: deviceUserId } });
  if (!row?.customerId) throw deviceUserNotFound();
  if (actor.actorType === 'customer' && row.customerId !== actor.customerId) throw deviceUserNotFound();
  return row;
}

async function loadUserDevice(client: DbClient, actor: ActorContext, deviceId: string) {
  const device = await client.device.findFirst({
    where: { id: deviceId, ...(actor.actorType === 'customer' ? { customerId: actor.customerId ?? '' } : {}) },
    select: { id: true, customerId: true, siteId: true, lifecycleStatus: true, deviceUserState: true },
  });
  if (!device?.customerId) throw deviceUserNotFound();
  return { ...device, customerId: device.customerId };
}

function auditActor(actor: ActorContext): { actorId: string; actorRole: string } {
  return { actorId: actor.actorId, actorRole: actor.roles[0] };
}

/** 事务内向设备发 USERS_CHANGED（Outbox，deviceAction=SYNC）。 */
async function enqueueUsersChanged(
  tx: DbClient,
  deviceId: string,
  deviceUserId: string,
  entityVersion: number,
): Promise<void> {
  const outbox = (tx as unknown as Record<string, unknown>).outboxEvent as OutboxDelegate;
  await outbox.create({
    data: {
      eventType: USERS_CHANGED_NOTIFICATION,
      aggregateType: 'deviceUser',
      aggregateId: deviceUserId,
      payload: {
        topic: notificationTopic(deviceId),
        data: { type: USERS_CHANGED_NOTIFICATION, action: 'SYNC' },
        deviceId,
        deviceUserId,
        entityVersion,
      },
    },
  });
}

export interface DeviceUserWriteInput {
  readonly deviceId: string;
  readonly deviceUserId: string;
  readonly ifMatchVersion: number;
  readonly reason: string;
  readonly password: string;
}

export async function updateDeviceUser(
  deps: DeviceUserDeps,
  actor: ActorContext,
  input: DeviceUserWriteInput,
): Promise<DeviceUserView> {
  const row = await loadUser(deps.client, actor, input.deviceUserId);
  if (!row.fixedDeviceId) throw deviceUserConflict('Legacy device accounts are read-only');
  if (row.fixedDeviceId !== input.deviceId) throw deviceUserNotFound();
  const deviceId = row.fixedDeviceId;
  const passwordHash = await (deps.hashPassword ?? hashDeviceUserPassword)(input.password);
  if (!isFixedDeviceVerifier(passwordHash)) throw deviceUserConflict('Invalid device password verifier');

  return audited<DeviceUserView>(
    deps.client,
    {
      objectType: 'deviceUser',
      objectId: row.id,
      action: 'device.user.update',
      reason: accountAuditReason(input.reason, input.password),
      ...auditActor(actor),
      customerId: row.customerId,
      beforeValue: { deviceId, role: row.username, version: input.ifMatchVersion },
      afterValue: { deviceId, role: row.username, version: input.ifMatchVersion + 1, passwordRotated: true },
    },
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM devices WHERE id = ${deviceId} FOR UPDATE`;
      const device = await loadUserDevice(tx, actor, deviceId);
      if (device.customerId !== row.customerId) throw deviceUserNotFound();
      if (device.lifecycleStatus === 'Retired') throw deviceUserConflict('The device is retired');
      const at = deps.now?.() ?? new Date();
      const assignment = await tx.deviceAssignment.findFirst({
        where: {
          deviceId,
          customerId: row.customerId,
          siteId: device.siteId ?? '',
          status: 'ACTIVE',
          assignedAt: { lte: at },
          OR: [{ endedAt: null }, { endedAt: { gt: at } }],
        },
        select: { id: true },
      });
      if (!assignment) throw deviceUserNotFound();
      const { count } = await users(tx).updateMany({
        where: {
          id: row.id,
          fixedDeviceId: deviceId,
          customerId: row.customerId,
          status: 'ACTIVE',
          version: input.ifMatchVersion,
          assignments: { some: { deviceId, customerId: row.customerId, status: 'ACTIVE' } },
        },
        data: { passwordHash, version: { increment: 1 } },
      });
      if (count !== 1) throw deviceUserVersionConflict();
      if (device.deviceUserState !== 'READY') {
        // The admin path never reads back a verifier. Sync independently validates both PHCs.
        const configured = await tx.deviceUser.count({
          where: {
            fixedDeviceId: deviceId,
            customerId: row.customerId,
            status: 'ACTIVE',
            passwordHash: { not: null },
            assignments: { some: { deviceId, customerId: row.customerId, status: 'ACTIVE' } },
          },
        });
        if (configured === 2) {
          await tx.device.update({ where: { id: deviceId }, data: { deviceUserState: 'READY' } });
        }
      }
      await enqueueUsersChanged(tx, deviceId, row.id, input.ifMatchVersion + 1);
      return toView(await loadUser(tx, actor, row.id));
    },
  );
}

// ---------- 查询 ----------

export interface ListDeviceUsersFilter {
  readonly scopeDeviceId?: string;
  readonly eligible?: boolean;
  readonly customerId?: string | undefined;
  readonly region?: string | undefined;
  readonly subregion?: string | undefined;
  readonly deviceId?: string | undefined;
  readonly status?: string | undefined;
  readonly keyword?: string | undefined;
}

/** Resolve names only for customer IDs already obtained from authorized device-user rows. */
async function loadCustomerNames(client: DbClient, customerIds: readonly string[]): Promise<Map<string, string>> {
  if (customerIds.length === 0) return new Map();
  const customers = await client.customer.findMany({
    where: { id: { in: [...new Set(customerIds)] }, deletedAt: null },
    select: { id: true, name: true },
  });
  return new Map(customers.map(({ id, name }) => [id, name.trim()]));
}

/** 列表（device-user:read）：Customer 租户隔离；返回 ACTIVE 分配设备数。 */
export async function listDeviceUsers(
  deps: DeviceUserDeps,
  actor: ActorContext,
  filter: ListDeviceUsersFilter = {},
): Promise<DeviceUserListItemView[]> {
  if (filter.status !== undefined && !['ACTIVE', 'DISABLED'].includes(filter.status)) {
    throw deviceUserValidationFailed('status must be ACTIVE or DISABLED');
  }
  const scope =
    filter.scopeDeviceId === undefined ? undefined : await loadUserDevice(deps.client, actor, filter.scopeDeviceId);
  if (
    scope &&
    ((filter.customerId && filter.customerId !== scope.customerId) || (filter.deviceId && filter.deviceId !== scope.id))
  ) {
    throw deviceUserNotFound();
  }
  const scopedCustomer = scope?.customerId ?? (actor.actorType === 'customer' ? actor.customerId : filter.customerId);
  if (scopedCustomer === null || filter.eligible) return [];
  const hasTopologyFilter =
    filter.region !== undefined || filter.subregion !== undefined || filter.deviceId !== undefined;
  let matchingDeviceIds: readonly string[] | undefined;
  if (hasTopologyFilter) {
    const deviceRows = await (
      (deps.client as unknown as Record<string, unknown>).device as {
        findMany(args: Record<string, unknown>): Promise<readonly { id: string }[]>;
      }
    ).findMany({
      where: {
        ...(scopedCustomer !== undefined ? { customerId: scopedCustomer } : {}),
        ...(filter.deviceId !== undefined ? { id: filter.deviceId } : {}),
        ...(filter.region !== undefined || filter.subregion !== undefined
          ? {
              site: {
                ...(filter.region !== undefined ? { region: filter.region } : {}),
                ...(filter.subregion !== undefined ? { subregion: filter.subregion } : {}),
              },
            }
          : {}),
      },
      select: { id: true },
    });
    matchingDeviceIds = deviceRows.map((row) => row.id);
  }
  const inScope =
    scope === undefined ? undefined : { deviceId: scope.id, customerId: scope.customerId, status: 'ACTIVE' };
  const rows = await users(deps.client).findMany({
    where: {
      customerId: scopedCustomer ?? { not: null },
      ...(inScope
        ? { assignments: { some: inScope } }
        : matchingDeviceIds !== undefined
          ? { assignments: { some: { status: 'ACTIVE', deviceId: { in: [...matchingDeviceIds] } } } }
          : {}),
      ...(filter.status !== undefined ? { status: filter.status } : {}),
      ...(filter.keyword !== undefined && filter.keyword.trim() !== ''
        ? {
            OR: [
              { username: { contains: filter.keyword.trim() } },
              { displayName: { contains: filter.keyword.trim() } },
            ],
          }
        : {}),
    },
    select: {
      ...ADMIN_USER_SELECT,
      assignments: { where: inScope ?? { status: 'ACTIVE' }, select: { deviceId: true } },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 200,
  });
  const customerNames = await loadCustomerNames(
    deps.client,
    rows.map((row) => row.customerId),
  );
  return rows.map((row) => ({
    ...toView(row),
    customerName: customerNames.get(row.customerId) || null,
    activeDeviceCount: row.assignments.length,
  }));
}

/** 详情（device-user:read）：含分配历史（ACTIVE/REVOKED）；跨 Customer → 404。 */
export async function getDeviceUser(
  deps: DeviceUserDeps,
  actor: ActorContext,
  deviceUserId: string,
  scopeDeviceId?: string,
): Promise<DeviceUserDetailView> {
  const row = await loadUser(deps.client, actor, deviceUserId);
  const device = scopeDeviceId === undefined ? undefined : await loadUserDevice(deps.client, actor, scopeDeviceId);
  if (device && device.customerId !== row.customerId) throw deviceUserNotFound();
  const rows = await assignments(deps.client).findMany({
    where: {
      deviceUserId: row.id,
      customerId: row.customerId,
      ...(device ? { deviceId: device.id } : {}),
      ...(row.fixedDeviceId ? { status: 'ACTIVE' } : {}),
    },
    orderBy: [{ assignedAt: 'desc' }, { id: 'desc' }],
  });
  if (device && !rows.some(({ status }) => status === 'ACTIVE')) throw deviceUserNotFound();
  const outbox = (deps.client as unknown as Record<string, unknown>).outboxEvent as OutboxDelegate;
  const events = await outbox.findMany({
    where: {
      aggregateType: 'deviceUser',
      aggregateId: row.id,
      eventType: USERS_CHANGED_NOTIFICATION,
      ...(device ? { payload: { path: ['deviceId'], equals: device.id } } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 500,
  });
  const receipts = await (
    (deps.client as unknown as Record<string, unknown>).deviceUserSyncReceipt as SyncReceiptDelegate
  ).findMany({
    where: {
      deviceUserId: row.id,
      entityVersion: { gte: row.bindingVersion, lte: row.version },
      ...(device ? { deviceId: device.id } : {}),
    },
    orderBy: [{ entityVersion: 'desc' }, { servedAt: 'desc' }],
    distinct: ['deviceId'],
    take: 500,
  });
  const latestReceiptByDevice = new Map<string, (typeof receipts)[number]>();
  for (const receipt of receipts) {
    if (!latestReceiptByDevice.has(receipt.deviceId)) latestReceiptByDevice.set(receipt.deviceId, receipt);
  }
  const latestByDevice = new Map<string, DeviceUserSyncStateView>();
  for (const event of events) {
    const payload = event.payload as { deviceId?: unknown; entityVersion?: unknown } | null;
    const deviceId = typeof payload?.deviceId === 'string' ? payload.deviceId : null;
    if (deviceId === null || (device && deviceId !== device.id)) continue;
    // 连续改密时通知和回执时间可能相同，按账户版本确定先后。
    const entityVersion = typeof payload?.entityVersion === 'number' ? payload.entityVersion : null;
    if (
      row.fixedDeviceId &&
      (entityVersion === null || entityVersion < row.bindingVersion || entityVersion > row.version)
    )
      continue;
    const previous = latestByDevice.get(deviceId);
    if (previous && (previous.entityVersion ?? 0) >= (entityVersion ?? 0)) continue;
    const status = ['PENDING', 'PUBLISHED', 'FAILED'].includes(event.status)
      ? (event.status as 'PENDING' | 'PUBLISHED' | 'FAILED')
      : 'PENDING';
    const latest = latestReceiptByDevice.get(deviceId);
    // 未覆盖当前通知版本的旧回执不能充当新密码的交付确认。
    const receipt = latest && entityVersion !== null && latest.entityVersion < entityVersion ? undefined : latest;
    latestByDevice.set(deviceId, {
      deviceId,
      entityVersion,
      notificationStatus: status,
      notificationPublishedAt: event.publishedAt?.toISOString() ?? null,
      deliveredEntityVersion: receipt?.entityVersion ?? null,
      snapshotStatus: receipt ? (receipt.acknowledgedAt ? 'ACKNOWLEDGED' : 'SERVED') : 'NOT_SERVED',
      snapshotServedAt: receipt?.servedAt.toISOString() ?? null,
      deviceReportedLastSyncAt: receipt?.deviceReportedLastSyncAt?.toISOString() ?? null,
      deviceApplyStatus: 'NOT_REPORTED',
    });
  }
  for (const assignment of rows) {
    if (!latestByDevice.has(assignment.deviceId)) {
      const receipt = latestReceiptByDevice.get(assignment.deviceId);
      latestByDevice.set(assignment.deviceId, {
        deviceId: assignment.deviceId,
        entityVersion: null,
        notificationStatus: 'NOT_REQUESTED',
        notificationPublishedAt: null,
        deliveredEntityVersion: receipt?.entityVersion ?? null,
        snapshotStatus: receipt ? (receipt.acknowledgedAt ? 'ACKNOWLEDGED' : 'SERVED') : 'NOT_SERVED',
        snapshotServedAt: receipt?.servedAt.toISOString() ?? null,
        deviceReportedLastSyncAt: receipt?.deviceReportedLastSyncAt?.toISOString() ?? null,
        deviceApplyStatus: 'NOT_REPORTED',
      });
    }
  }
  const customerNames = await loadCustomerNames(deps.client, [row.customerId]);
  return {
    ...toView(row),
    customerName: customerNames.get(row.customerId) || null,
    assignments: rows.map(toAssignmentView),
    syncStates: [...latestByDevice.values()],
  };
}

// ---------- Sync 读取路径（BE-SYNC-01 消费） ----------

export interface DeviceUserSyncEntry {
  readonly role?: DeviceAccountRole;
  readonly userId: string;
  readonly version: number;
  readonly username: string;
  readonly displayName: string;
  readonly passwordHash: string;
  readonly status: 'ACTIVE';
}

/** 只从数据库取本设备的完整有效账户列表，避免读取同客户其他设备的验证材料。 */
export async function listDeviceUsersForSync(
  deps: DeviceUserDeps,
  customerId: string,
  deviceId: string,
  state?: string,
): Promise<DeviceUserSyncEntry[]> {
  if (!customerId || !deviceId) return [];
  const mode =
    state ??
    (
      await deps.client.device.findFirst({
        where: { id: deviceId, customerId },
        select: { deviceUserState: true },
      })
    )?.deviceUserState;
  if (mode !== 'LEGACY' && mode !== 'READY') return [];
  const fixed = mode === 'READY';
  const rows = await deps.client.deviceUser.findMany({
    where: {
      customerId,
      status: 'ACTIVE',
      passwordHash: { not: null },
      fixedDeviceId: fixed ? deviceId : null,
      assignments: { some: { customerId, deviceId, status: 'ACTIVE' } },
    },
    select: { id: true, username: true, displayName: true, version: true, passwordHash: true },
    orderBy: { id: 'asc' },
  });
  if (
    fixed &&
    (rows.length !== 2 ||
      rows[0]!.id === rows[1]!.id ||
      !['admin', 'operator'].every((role) =>
        rows.some((row) => row.username === role && isFixedDeviceVerifier(row.passwordHash)),
      ))
  )
    return [];
  return rows.map((row) => ({
    ...(fixed ? { role: row.username as DeviceAccountRole } : {}),
    userId: row.id,
    version: row.version,
    username: row.username,
    displayName: row.displayName ?? row.username,
    passwordHash: row.passwordHash!,
    status: 'ACTIVE',
  }));
}
