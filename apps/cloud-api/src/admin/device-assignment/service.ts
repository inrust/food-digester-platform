/**
 * BE-DEV-02 Device Assignment 领域服务：分配/调整 Customer 和 Site。
 *
 * 规则（技术对接要求）：
 * - 归属变更仅 Onboarded/Assigned 生命周期合法；首次分配（Onboarded）经 DOM-01 transitionLifecycle
 *   迁移到 Assigned（该迁移按 DOM-01 迁移表仅 PlatformSuperAdmin 可执行，Operator 触发 403）；
 *   Assigned 状态下的调整为同状态再分配（无生命周期迁移）；
 * - Site 必须属于目标 Customer（跨 Customer Site → 400）；Customer/Site 不存在或已删除 → 404；
 * - Assignment 历史与 Authorization Window：device_assignments 每行即一段授权窗口
 *   （[assignedAt, endedAt)）；再分配时当前 ACTIVE 行闭合（ENDED + endedAt），新行 ACTIVE；
 * - 每次真实变更恰好生成一个 ASSIGNMENT_CHANGED Notification（经 Outbox，下行分发器投递）；
 * - CP-11：购买/租赁标记属于分配窗口，存量补录只更新指定的当前有效窗口，不改变归属或生命周期；
 * - 幂等：相同目标重放无写入；设备行锁串行化并发分配，异目标冲突返回 409；
 * - 内联新站点与分配同事务；现有站点必须启用，由行锁保护站点状态和删除约束；
 * - 转客前必须结束原授权，不自动撤销、转移或创建 License。
 *
 * 审计：DOM-03 audited（device.assignment.assign），SUCCESS 与业务同事务，失败记 FAILURE；
 * 首次分配的 DOM-01 状态历史（lifecycle Onboarded→Assigned）同事务落库。
 */
import type { DbClient } from '@fdp/database';
import { audited, recordAudit } from '@fdp/database';
import { transitionLifecycle } from '@fdp/domain';
import { AuthError, requirePermission } from '@fdp/auth';
import type { ActorContext } from '@fdp/auth';
import { BLOCKING_LICENSE_STATUSES } from '../license/service.js';
import { createSite, parseSiteCreate } from '../site/service.js';
import type { SiteCreateInput } from '../site/service.js';
import { lockSite } from '../site/repository.js';
import {
  assignmentConflict,
  assignmentNotFound,
  assignmentStateNotAllowed,
  assignmentValidationFailed,
} from './errors.js';
import { parseStrictObject } from '../shared/strict-object.js';

export const ASSIGNMENT_CHANGED_NOTIFICATION = 'ASSIGNMENT_CHANGED' as const;
export const ASSIGNABLE_LIFECYCLES = ['Onboarded', 'Assigned'] as const;

const notificationTopic = (deviceId: string): string => `bnx/device/${deviceId}/notification`;

export type CustomerType = 'Purchased' | 'Leased';

interface AssignmentTypeChange {
  readonly deviceId: string;
  readonly assignmentId: string;
  readonly expectedCustomerType: CustomerType | null;
  readonly customerType: CustomerType | null;
}

export type AssignDeviceInput = {
  readonly customerType?: CustomerType | null;
  readonly deviceId: string;
  readonly customerId: string;
  readonly reason?: string | undefined;
} & (
  { readonly siteId: string; readonly newSite?: never } | { readonly siteId?: never; readonly newSite: SiteCreateInput }
);

export interface AssignmentView {
  readonly assignmentId: string;
  readonly deviceId: string;
  readonly customerId: string;
  readonly siteId: string;
  readonly customerType: CustomerType | null;
  readonly status: string;
  readonly assignedBy: string;
  readonly reason: string | null;
  /** 授权窗口起点。 */
  readonly assignedAt: string;
  /** 授权窗口终点（ACTIVE 为 null）。 */
  readonly endedAt: string | null;
  /** 操作后的设备生命周期。 */
  readonly lifecycleStatus: string;
  /** 本次是否真实产生了 ASSIGNMENT_CHANGED 通知（重放为 null）。 */
  readonly notification: typeof ASSIGNMENT_CHANGED_NOTIFICATION | null;
  /** 幂等重放：目标与当前 ACTIVE 分配一致，未产生任何写入。 */
  readonly replayed: boolean;
}

interface DeviceRow {
  readonly id: string;
  readonly customerId: string | null;
  readonly siteId: string | null;
  readonly lifecycleStatus: string;
}

interface AssignmentRow {
  readonly id: string;
  readonly deviceId: string;
  readonly customerId: string;
  readonly siteId: string;
  readonly customerType: CustomerType | null;
  readonly status: string;
  readonly assignedBy: string;
  readonly reason: string | null;
  readonly assignedAt: Date;
  readonly endedAt: Date | null;
}

interface DeviceDelegate {
  findFirst(args: { where: Record<string, unknown> }): Promise<DeviceRow | null>;
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
}

interface AssignmentDelegate {
  findFirst(args: Record<string, unknown>): Promise<AssignmentRow | null>;
  findMany(args: Record<string, unknown>): Promise<AssignmentRow[]>;
  create(args: { data: Record<string, unknown> }): Promise<AssignmentRow>;
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
}

interface StateHistoryDelegate {
  create(args: { data: Record<string, unknown> }): Promise<unknown>;
}

function devices(client: DbClient): DeviceDelegate {
  return (client as unknown as Record<string, unknown>).device as DeviceDelegate;
}

function assignments(client: DbClient): AssignmentDelegate {
  return (client as unknown as Record<string, unknown>).deviceAssignment as AssignmentDelegate;
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'P2002';
}

function toView(
  row: AssignmentRow,
  lifecycleStatus: string,
  notification: typeof ASSIGNMENT_CHANGED_NOTIFICATION | null,
  replayed: boolean,
): AssignmentView {
  return {
    assignmentId: row.id,
    deviceId: row.deviceId,
    customerId: row.customerId,
    siteId: row.siteId,
    customerType: row.customerType,
    status: row.status,
    assignedBy: row.assignedBy,
    reason: row.reason,
    assignedAt: row.assignedAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    lifecycleStatus,
    notification,
    replayed,
  };
}

function parseCustomerType(value: unknown): CustomerType | null {
  if (value === 'Purchased' || value === 'Leased' || value === null) return value;
  throw assignmentValidationFailed('Customer type must be Purchased, Leased or null');
}

/** Keep metadata-only edits disjoint from operations that can transfer a device. */
export function parseAssignInput(deviceId: string, body: unknown): AssignDeviceInput | AssignmentTypeChange {
  if (body && typeof body === 'object' && Object.hasOwn(body, 'assignmentId')) {
    const input = parseStrictObject(
      body,
      ['assignmentId', 'customerType', 'expectedCustomerType'],
      assignmentValidationFailed,
    );
    if (typeof input.assignmentId !== 'string' || !input.assignmentId.trim())
      throw assignmentValidationFailed('assignmentId is required');
    return {
      deviceId,
      assignmentId: input.assignmentId,
      customerType: parseCustomerType(input.customerType),
      expectedCustomerType: parseCustomerType(input.expectedCustomerType),
    };
  }
  const input = parseStrictObject(
    body,
    ['customerId', 'siteId', 'newSite', 'reason', 'customerType'],
    assignmentValidationFailed,
  );
  const customerId =
    typeof input.customerId === 'string' && input.customerId.trim().length > 0 ? input.customerId.trim() : null;
  if (!customerId) throw assignmentValidationFailed('customerId is required');
  const siteId = typeof input.siteId === 'string' && input.siteId.trim().length > 0 ? input.siteId.trim() : null;
  if ((input.siteId === undefined) === (input.newSite === undefined)) {
    throw assignmentValidationFailed('Provide exactly one of siteId and newSite');
  }
  if (!siteId && input.newSite === undefined) throw assignmentValidationFailed('siteId is required');
  const reason =
    input.reason === undefined || input.reason === null
      ? undefined
      : typeof input.reason === 'string'
        ? input.reason
        : (() => {
            throw assignmentValidationFailed('reason must be a string');
          })();
  const scope = {
    deviceId,
    customerId,
    ...(input.customerType !== undefined ? { customerType: parseCustomerType(input.customerType) } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
  if (siteId) return { ...scope, siteId };
  const newSite = parseStrictObject(
    input.newSite,
    ['name', 'region', 'subregion', 'timezone'],
    assignmentValidationFailed,
  );
  return { ...scope, newSite: parseSiteCreate({ ...newSite, customerId }) };
}

async function loadCurrentAssignment(client: DbClient, deviceId: string): Promise<AssignmentRow | null> {
  return assignments(client).findFirst({ where: { deviceId, status: 'ACTIVE' } });
}

async function notifyAssignment(tx: DbClient, row: AssignmentRow) {
  await tx.outboxEvent.create({
    data: {
      eventType: ASSIGNMENT_CHANGED_NOTIFICATION,
      aggregateType: 'device',
      aggregateId: row.deviceId,
      payload: {
        topic: notificationTopic(row.deviceId),
        data: { type: ASSIGNMENT_CHANGED_NOTIFICATION, action: 'SYNC' },
        assignmentId: row.id,
      },
    },
  });
}

/** Same device lock as reassignment. Never close an authorization window to correct a label. */
export async function updateAssignmentType(
  client: DbClient,
  actor: ActorContext,
  input: AssignmentTypeChange,
  now: () => Date,
): Promise<AssignmentView> {
  const { deviceId, assignmentId, customerType, expectedCustomerType } = input;
  return audited<AssignmentView>(
    client,
    {
      objectType: 'device',
      objectId: deviceId,
      action: 'device.assignment.customer_type',
      actorId: actor.actorId,
      actorRole: actor.roles[0],
      customerId: (result: unknown) => (result as AssignmentView).customerId,
      auditSuccessWhen: (result) => !result.replayed,
      beforeValue: { assignmentId, customerType: expectedCustomerType },
      afterValue: { assignmentId, customerType },
    },
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM devices WHERE id = ${deviceId} FOR UPDATE`;
      const device = await devices(tx).findFirst({ where: { id: deviceId } });
      if (!device) throw assignmentNotFound();
      if (!['Assigned', 'Licensed', 'Active', 'Suspended'].includes(device.lifecycleStatus))
        throw assignmentStateNotAllowed(device.lifecycleStatus);
      const current = await loadCurrentAssignment(tx, deviceId);
      const at = now();
      if (
        !current ||
        current.id !== assignmentId ||
        current.customerId !== device.customerId ||
        current.siteId !== device.siteId ||
        current.assignedAt > at ||
        (current.endedAt && current.endedAt <= at)
      )
        throw assignmentConflict('The assignment is no longer current; refresh and retry');
      if (current.customerType === customerType) return toView(current, device.lifecycleStatus, null, true);
      if (current.customerType !== expectedCustomerType)
        throw assignmentConflict('The customer type has changed; refresh and retry');
      const updated = await tx.deviceAssignment.update({
        where: { id: assignmentId },
        data: { customerType },
      });
      await notifyAssignment(tx, updated);
      return toView(updated, device.lifecycleStatus, ASSIGNMENT_CHANGED_NOTIFICATION, false);
    },
  );
}

export async function assignDevice(
  rootClient: DbClient,
  actor: ActorContext,
  input: AssignDeviceInput,
  now: () => Date = () => new Date(),
): Promise<AssignmentView> {
  const device = await devices(rootClient).findFirst({ where: { id: input.deviceId } });
  if (!device) throw assignmentNotFound();
  if (!(ASSIGNABLE_LIFECYCLES as readonly string[]).includes(device.lifecycleStatus)) {
    throw assignmentStateNotAllowed(device.lifecycleStatus);
  }
  if (input.newSite !== undefined) requirePermission(actor, 'site:write');

  const reason = input.reason?.trim() || null;
  const execute = async (tx: DbClient): Promise<AssignmentView> => {
    await tx.$queryRaw`SELECT id FROM devices WHERE id = ${input.deviceId} FOR UPDATE`;
    const fresh = await devices(tx).findFirst({ where: { id: input.deviceId } });
    if (!fresh) throw assignmentNotFound();
    if (!(ASSIGNABLE_LIFECYCLES as readonly string[]).includes(fresh.lifecycleStatus)) {
      throw assignmentStateNotAllowed(fresh.lifecycleStatus);
    }
    if (device.lifecycleStatus === 'Onboarded' && actor.roles[0] !== 'PlatformSuperAdmin') {
      throw new AuthError('FORBIDDEN', 'Only a platform administrator may make the first assignment');
    }
    const customer = await tx.customer.findFirst({
      where: { id: input.customerId, deletedAt: null },
      select: { id: true },
    });
    if (!customer) throw assignmentNotFound('The referenced customer does not exist');

    let siteId = input.siteId;
    if (siteId !== undefined) {
      await lockSite(tx, siteId);
      const site = await tx.site.findFirst({
        where: { id: siteId, deletedAt: null },
        select: { customerId: true, status: true },
      });
      if (!site) throw assignmentNotFound('The referenced site does not exist');
      if (site.customerId !== input.customerId) {
        throw assignmentValidationFailed('siteId does not belong to the given customerId');
      }
      if (site.status !== 'ACTIVE') throw assignmentConflict('The site must be reactivated before assignment');
      const current = await loadCurrentAssignment(tx, input.deviceId);
      if (
        current &&
        current.customerId === input.customerId &&
        current.siteId === siteId &&
        fresh.customerId === current.customerId &&
        fresh.siteId === current.siteId
      ) {
        if (input.customerType !== undefined && input.customerType !== current.customerType)
          throw assignmentConflict('Edit the current assignment by ID to change the customer type');
        return toView(current, fresh.lifecycleStatus, null, true);
      }
    }

    if (
      fresh.lifecycleStatus !== device.lifecycleStatus ||
      fresh.customerId !== device.customerId ||
      fresh.siteId !== device.siteId
    ) {
      throw assignmentConflict('The device assignment changed concurrently; refresh and retry');
    }
    // 与创建 License 使用同一设备锁。转客不得隐式撤销或改写原客户的授权。
    if (fresh.customerId !== input.customerId) {
      const pending = await tx.license.findFirst({
        where: { deviceId: input.deviceId, status: { in: [...BLOCKING_LICENSE_STATUSES] } },
        select: { id: true },
      });
      if (pending)
        throw assignmentConflict('Close the existing license before transferring the device to another customer');
    }
    const lease = await tx.contractDevice.findFirst({
      where: {
        deviceId: input.deviceId,
        termId: { not: null },
        status: 'ACTIVE',
        OR: [{ validTo: null }, { validTo: { gt: now() } }],
      },
      select: { id: true },
    });
    if (lease)
      throw assignmentConflict('End the current and scheduled contract associations before transferring the device');
    if (input.newSite !== undefined)
      siteId = (await createSite(tx, actor, { ...input.newSite, customerId: input.customerId })).id;
    if (siteId === undefined) throw assignmentValidationFailed('siteId is required');

    // 首次分配：DOM-01 Onboarded → Assigned（角色/前置由领域层强制）
    let toLifecycle: string = device.lifecycleStatus;
    if (device.lifecycleStatus === 'Onboarded') {
      const effects = transitionLifecycle(
        { id: device.id, lifecycleStatus: 'Onboarded', operationalStatus: null },
        'Assigned',
        {
          actorType: 'ADMIN',
          actorId: actor.actorId,
          actorRole: actor.roles[0] as 'PlatformSuperAdmin' | 'PlatformOperator',
        },
        { assignment: { customerId: input.customerId, siteId } },
      );
      const { count } = await devices(tx).updateMany({
        where: { id: device.id, lifecycleStatus: 'Onboarded' },
        data: { customerId: input.customerId, siteId, lifecycleStatus: 'Assigned' },
      });
      if (count === 0) throw assignmentConflict('The device state was changed concurrently; refresh and retry');
      toLifecycle = 'Assigned';
      const stateHistory = (tx as unknown as Record<string, unknown>).deviceStateHistory as StateHistoryDelegate;
      for (const entry of effects.stateHistory) {
        await stateHistory.create({
          data: {
            deviceId: entry.deviceId,
            axis: entry.axis,
            fromStatus: entry.fromStatus,
            toStatus: entry.toStatus,
            actorType: entry.actorType,
            actorId: entry.actorId,
            reason: entry.reason,
          },
        });
      }
    } else {
      // Assigned 同状态再分配：仅更新归属（无生命周期迁移）
      const { count } = await devices(tx).updateMany({
        where: { id: device.id, lifecycleStatus: 'Assigned' },
        data: { customerId: input.customerId, siteId },
      });
      if (count === 0) throw assignmentConflict('The device state was changed concurrently; refresh and retry');
    }

    // 新旧授权窗口共用同一个边界。
    const assignedAt = now();
    await assignments(tx).updateMany({
      where: { deviceId: device.id, status: 'ACTIVE' },
      data: { status: 'ENDED', endedAt: assignedAt },
    });
    const row = await assignments(tx).create({
      data: {
        deviceId: device.id,
        customerId: input.customerId,
        siteId,
        customerType: input.customerType ?? null,
        status: 'ACTIVE',
        assignedBy: actor.actorId,
        assignedAt,
        reason,
      },
    });

    await notifyAssignment(tx, row);
    return toView(row, toLifecycle, ASSIGNMENT_CHANGED_NOTIFICATION, false);
  };

  const audit = {
    objectType: 'device',
    objectId: input.deviceId,
    action: 'device.assignment.assign',
    reason,
    actorId: actor.actorId,
    actorRole: actor.roles[0],
    customerId: input.customerId,
  };
  const auditAfter = ({ assignmentId, customerId, siteId, customerType, lifecycleStatus }: AssignmentView) => ({
    assignmentId,
    customerId,
    siteId,
    customerType,
    lifecycleStatus,
  });
  try {
    if (!('$connect' in rootClient)) {
      const result = await execute(rootClient);
      if (!result.replayed) {
        await recordAudit(rootClient, { ...audit, result: 'SUCCESS', afterValue: auditAfter(result) });
      }
      return result;
    }
    return await audited(
      rootClient,
      {
        ...audit,
        auditSuccessWhen: (result) => !result.replayed,
        afterValue: (result: unknown) => auditAfter(result as AssignmentView),
      },
      execute,
    );
  } catch (err) {
    if (isUniqueViolation(err)) throw assignmentConflict('A conflicting assignment was created concurrently');
    throw err;
  }
}

/** Assignment 历史（含已闭合授权窗口），按 assignedAt 倒序，上限 50 条。 */
export async function listAssignmentHistory(
  client: DbClient,
  deviceId: string,
  lifecycleStatus: string,
  customerId?: string,
): Promise<AssignmentView[]> {
  const rows = await assignments(client).findMany({
    where: { deviceId, ...(customerId !== undefined ? { customerId } : {}) },
    orderBy: [{ assignedAt: 'desc' }, { status: 'asc' }, { id: 'desc' }],
    take: 50,
  });
  return rows.map((row) => toView(row, lifecycleStatus, null, false));
}
